#!/usr/bin/env node
/**
 * recording-redact — 录制目录敏感信息审查器
 *
 * 扫描 record-and-replay 产出的录制目录，找出上游引擎漏掉的敏感残留：
 *   - events.jsonl        启发式脱敏有漏网（字段名不在词表里就不脱敏）
 *   - desktop-events.jsonl 完全没有脱敏，每个按键都是原始的
 *   - trace-*.zip         DOM 快照含原始输入值，截图含屏幕上一切
 *   - screens/*.jpg       点击瞬间截图，无脱敏
 *   - .browser-profile    活的登录态 cookie，等同明文凭据
 *
 * 用法:
 *   node redact-scan.mjs <录制目录> [--json] [--apply] [--strip-trace] [--strip-screens]
 *
 *   （默认只读扫描，不改任何东西）
 *   --json          输出 JSON 而非可读报告
 *   --apply         把 events.jsonl / desktop-events.jsonl 里命中的敏感值改写为占位符
 *                   （原文件备份为 .prereduct.bak）
 *   --strip-trace   删除 trace-*.zip（未脱敏的 DOM 快照与截图）
 *   --strip-screens 删除 screens/ 目录下的截图
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';

const args = process.argv.slice(2);
const AS_JSON = args.includes('--json');
const APPLY = args.includes('--apply');
const STRIP_TRACE = args.includes('--strip-trace');
const STRIP_SCREENS = args.includes('--strip-screens');
let dir = args.find((a) => !a.startsWith('--'));

if (!dir) {
  console.error('用法: node redact-scan.mjs <录制目录> [--json] [--apply] [--strip-trace] [--strip-screens]');
  process.exit(1);
}
dir = dir.replace(/^~/, os.homedir());
if (!fs.existsSync(dir)) {
  console.error(`目录不存在: ${dir}`);
  process.exit(1);
}

/* ---------- 检测规则 ---------- */
// severity: high = 确定是凭据/身份信息；medium = 疑似；low = 需人工判断
const RULES = [
  // 云厂商与通用密钥
  { id: 'aws-akid',    severity: 'high',   label: 'AWS Access Key ID',      re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: 'tencent-sid', severity: 'high',   label: '腾讯云 SecretId',        re: /\bAKID[0-9A-Za-z]{13,40}\b/g },
  { id: 'aliyun-ak',   severity: 'high',   label: '阿里云 AccessKey',       re: /\bLTAI[0-9A-Za-z]{12,24}\b/g },
  { id: 'gh-pat',      severity: 'high',   label: 'GitHub Token',           re: /\bgh[pousr]_[0-9A-Za-z]{16,255}\b/g },
  { id: 'openai-key',  severity: 'high',   label: 'OpenAI 风格密钥',        re: /\bsk-[0-9A-Za-z_-]{20,}\b/g },
  { id: 'slack-tok',   severity: 'high',   label: 'Slack Token',            re: /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/g },
  { id: 'jwt',         severity: 'high',   label: 'JWT',                    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { id: 'privkey',     severity: 'high',   label: '私钥块',                 re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g },
  { id: 'bearer',      severity: 'high',   label: 'Bearer 令牌',            re: /\bBearer\s+[0-9A-Za-z._~+/-]{16,}={0,2}/g },
  // 中国大陆身份与金融信息
  { id: 'cn-id',       severity: 'high',   label: '身份证号',               re: /\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/g },
  { id: 'cn-bank',     severity: 'high',   label: '银行卡号',               re: /\b(?:62|4\d|5[1-5]|35)\d{13,17}\b/g },
  { id: 'cn-phone',    severity: 'medium', label: '手机号',                 re: /(?<!\d)1[3-9]\d{9}(?!\d)/g },
  { id: 'email',       severity: 'medium', label: '邮箱地址',               re: /\b[0-9A-Za-z._%+-]+@[0-9A-Za-z.-]+\.[A-Za-z]{2,}\b/g },
  // 连接串与显式赋值
  { id: 'dbdsn',       severity: 'high',   label: '数据库连接串（含口令）', re: /\b(?:mysql|postgres(?:ql)?|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s:@/]+:[^\s@/]+@[^\s"']+/gi },
  { id: 'urlcred',     severity: 'high',   label: 'URL 内嵌凭据',           re: /\bhttps?:\/\/[^\s:@/]+:[^\s@/]{3,}@[^\s"']+/g },
  // 中文关键词不能用 \b（\b 只在 ASCII 词边界生效，中文字符处不成立）
  { id: 'kvsecret',    severity: 'medium', label: '密钥类键值赋值',         re: /(?:pass(?:wd|word)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|授权码|密码|口令|密钥)["'\s]*[:=]["'\s]*([^\s",'}\]]{6,})/gi },
  { id: 'otp',         severity: 'medium', label: '疑似验证码/OTP',         re: /(?:验证码|动态码|校验码|短信码|OTP|one[-\s]?time(?:\s?code)?)[^0-9\n]{0,12}([0-9]{4,8})(?![0-9])/gi },
];

// events.jsonl 里这些是引擎已经处理过的标记，不算漏网
const ALREADY_MASKED = /\*\*\*MASKED\*\*\*|"masked"\s*:\s*true/;

/* ---------- 工具 ---------- */
function walk(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    let st;
    try { st = fs.lstatSync(cur); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      let kids = [];
      try { kids = fs.readdirSync(cur); } catch { continue; }
      for (const k of kids) stack.push(path.join(cur, k));
    } else if (st.isFile()) {
      out.push({ file: cur, size: st.size });
    }
  }
  return out;
}

function human(bytes) {
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0, n = bytes;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)}${u[i]}`;
}

// 只显示凭据的头尾，中间打码——报告本身不能变成新的泄露源
function preview(s) {
  const v = String(s).replace(/\s+/g, ' ').trim();
  if (v.length <= 12) return v.slice(0, 3) + '***';
  return `${v.slice(0, 5)}***${v.slice(-3)}（长度 ${v.length}）`;
}

/* ---------- 扫描文本类证据 ---------- */
function scanTextFile(file) {
  const hits = [];
  let content;
  try { content = fs.readFileSync(file, 'utf8'); } catch { return hits; }

  const lines = content.split('\n');
  lines.forEach((line, idx) => {
    if (!line.trim()) return;
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(line)) !== null) {
        const value = m[1] || m[0];
        // 引擎已脱敏的行跳过（同一行里出现 MASKED 标记）
        if (ALREADY_MASKED.test(line) && rule.id !== 'privkey') continue;
        // 明显是占位符的跳过
        if (/^[*x·•\u2022]+$/i.test(value) || /^(?:your|example|placeholder|xxx+|test)/i.test(value)) continue;
        hits.push({ rule: rule.id, label: rule.label, severity: rule.severity, line: idx + 1, preview: preview(value), raw: value });
        if (hits.length > 3000) return;
      }
    }
  });
  return hits;
}

/* ---------- 扫描 trace zip 内的文本条目 ---------- */
// Playwright trace 是 zip；不引入依赖，手工解析 central directory 后 inflate
function scanTraceZip(file) {
  const hits = [];
  let buf;
  try { buf = fs.readFileSync(file); } catch { return hits; }

  // 找 End of Central Directory
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 66000; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return hits;

  const entryCount = buf.readUInt16LE(eocd + 10);
  let ptr = buf.readUInt32LE(eocd + 16);

  for (let i = 0; i < entryCount; i++) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOff = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    // 只看文本类条目（trace/network/*.txt 等），跳过图片
    if (/\.(png|jpe?g|webp|woff2?|ttf|ico)$/i.test(name)) continue;
    if (compSize > 12 * 1024 * 1024) continue; // 太大的跳过，避免卡住

    try {
      const lnLen = buf.readUInt16LE(localOff + 26);
      const lxLen = buf.readUInt16LE(localOff + 28);
      const dataStart = localOff + 30 + lnLen + lxLen;
      const raw = buf.subarray(dataStart, dataStart + compSize);
      const text = (method === 8 ? zlib.inflateRawSync(raw) : raw).toString('utf8');

      for (const rule of RULES) {
        rule.re.lastIndex = 0;
        let m;
        while ((m = rule.re.exec(text)) !== null) {
          const value = m[1] || m[0];
          if (/^[*x·•\u2022]+$/i.test(value)) continue;
          hits.push({ rule: rule.id, label: rule.label, severity: rule.severity, entry: name, preview: preview(value) });
          if (hits.length > 800) return hits;
        }
      }
    } catch { /* 单个条目解压失败不影响整体 */ }
  }
  return hits;
}

/* ---------- 主流程 ---------- */
const files = walk(dir);
const report = {
  dir,
  scannedAt: new Date().toISOString(),
  totalFiles: files.length,
  totalBytes: files.reduce((a, f) => a + f.size, 0),
  findings: [],      // 文本证据命中
  traceFindings: [], // trace 内命中
  unmaskableAssets: [], // 无法脱敏、只能删的资产
  structural: [],    // 结构性风险（无需匹配即成立）
};

for (const { file, size } of files) {
  const base = path.basename(file);
  const rel = path.relative(dir, file);

  if (/\.jsonl$/.test(base)) {
    const hits = scanTextFile(file);
    if (hits.length) report.findings.push({ file: rel, kind: 'events', count: hits.length, hits });
    if (base === 'desktop-events.jsonl' || /^desktop-events-part\d+\.jsonl$/.test(base)) {
      report.structural.push({
        risk: 'desktop-no-masking',
        severity: 'high',
        file: rel,
        detail: '桌面事件流由上游引擎原样写入，不做任何脱敏——每个按键（含密码输入）都是明文。',
      });
    }
  } else if (/^(session|.*\.json)$/.test(base) && /\.json$/.test(base)) {
    const hits = scanTextFile(file);
    if (hits.length) report.findings.push({ file: rel, kind: 'json', count: hits.length, hits });
  } else if (/^trace-\d+\.zip$/.test(base)) {
    const hits = scanTraceZip(file);
    report.traceFindings.push({ file: rel, size, count: hits.length, hits: hits.slice(0, 60) });
    report.structural.push({
      risk: 'trace-not-masked',
      severity: 'high',
      file: rel,
      detail: 'Playwright trace 的 DOM 快照保存原始输入值（含 events.jsonl 里已遮蔽的那些），截图记录屏幕上一切可见内容。上游引擎明确不对 trace 脱敏。',
    });
  } else if (/\.(jpe?g|png|webp)$/i.test(base)) {
    report.unmaskableAssets.push({ file: rel, size, kind: 'screenshot' });
  } else if (/\.log$/.test(base)) {
    const hits = scanTextFile(file);
    if (hits.length) report.findings.push({ file: rel, kind: 'log', count: hits.length, hits });
  }
}

if (report.unmaskableAssets.length) {
  report.structural.push({
    risk: 'screenshots-raw',
    severity: 'high',
    file: `screens/（${report.unmaskableAssets.length} 张）`,
    detail: '点击瞬间截图为原始像素，无法脱敏，只能删除或人工逐张确认。已显形的 token、2FA 码、账户余额都会被拍下。',
  });
}

// 浏览器 profile 是全局资产，不在单次录制目录里，但必须提醒
const PROFILE = path.join(os.homedir(), '.agents', 'recordings', '.browser-profile');
if (fs.existsSync(PROFILE)) {
  const pf = walk(PROFILE);
  report.structural.push({
    risk: 'live-session-profile',
    severity: 'high',
    file: PROFILE,
    detail: `持久化浏览器 profile 存在（${pf.length} 个文件 / ${human(pf.reduce((a, f) => a + f.size, 0))}），内含活的登录 cookie 与 localStorage。Playwright 用 mock keychain 启动，等同明文凭据。任何复用它的回放技能都带着用户登录态在跑。绝不可提交、分享或未加密备份。`,
  });
}

/* ---------- 汇总等级 ---------- */
const allHits = [
  ...report.findings.flatMap((f) => f.hits),
  ...report.traceFindings.flatMap((f) => f.hits),
];
const counts = { high: 0, medium: 0, low: 0 };
for (const h of allHits) counts[h.severity] = (counts[h.severity] || 0) + 1;
for (const s of report.structural) counts[s.severity] = (counts[s.severity] || 0) + 1;

report.summary = {
  high: counts.high, medium: counts.medium, low: counts.low,
  verdict: counts.high > 0 ? 'BLOCK' : counts.medium > 0 ? 'REVIEW' : 'CLEAN',
};

/* ---------- 改写与清理 ---------- */
const actions = [];
if (APPLY) {
  for (const f of report.findings) {
    if (f.kind !== 'events' && f.kind !== 'json') continue;
    const abs = path.join(dir, f.file);
    let content = fs.readFileSync(abs, 'utf8');
    const values = [...new Set(f.hits.map((h) => h.raw).filter(Boolean))]
      .sort((a, b) => b.length - a.length); // 长的先替，避免子串误伤
    if (!values.length) continue;
    fs.copyFileSync(abs, `${abs}.preredact.bak`);
    let n = 0;
    for (const v of values) {
      const esc = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const before = content;
      content = content.replace(new RegExp(esc, 'g'), '***REDACTED***');
      if (content !== before) n++;
    }
    fs.writeFileSync(abs, content);
    actions.push(`已改写 ${f.file}：${n} 类敏感值 → ***REDACTED***（备份 ${path.basename(abs)}.preredact.bak）`);
  }
}
if (STRIP_TRACE) {
  for (const t of report.traceFindings) {
    const abs = path.join(dir, t.file);
    try { fs.rmSync(abs); actions.push(`已删除未脱敏 trace: ${t.file}（${human(t.size)}）`); } catch {}
  }
}
if (STRIP_SCREENS) {
  const sd = path.join(dir, 'screens');
  if (fs.existsSync(sd)) {
    const n = report.unmaskableAssets.length;
    try { fs.rmSync(sd, { recursive: true, force: true }); actions.push(`已删除截图目录 screens/（${n} 张）`); } catch {}
  }
}
report.actions = actions;

/* ---------- 输出 ---------- */
if (AS_JSON) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.summary.verdict === 'BLOCK' ? 3 : 0);
}

const VERDICT_TEXT = {
  BLOCK: '存在高危残留，生成技能前必须处理',
  REVIEW: '有疑似敏感内容，需人工确认',
  CLEAN: '未发现模式化敏感残留（不等于绝对安全）',
};

console.log(`\n# 录制脱敏审查报告\n`);
console.log(`录制目录: ${dir}`);
console.log(`扫描时间: ${report.scannedAt}`);
console.log(`文件规模: ${report.totalFiles} 个 / ${human(report.totalBytes)}`);
console.log(`\n判定: **${report.summary.verdict}** — ${VERDICT_TEXT[report.summary.verdict]}`);
console.log(`命中统计: 高危 ${counts.high} / 疑似 ${counts.medium} / 待判 ${counts.low}\n`);

if (report.structural.length) {
  console.log(`## 结构性风险（无需匹配即成立）\n`);
  for (const s of report.structural) {
    console.log(`- [${s.severity.toUpperCase()}] ${s.risk} — ${s.file}`);
    console.log(`  ${s.detail}`);
  }
  console.log('');
}

if (report.findings.length) {
  console.log(`## 文本证据命中\n`);
  for (const f of report.findings) {
    console.log(`### ${f.file}（${f.count} 处）\n`);
    const byRule = {};
    for (const h of f.hits) (byRule[h.label] ||= []).push(h);
    for (const [label, hs] of Object.entries(byRule)) {
      const sev = hs[0].severity.toUpperCase();
      console.log(`- [${sev}] ${label} × ${hs.length}`);
      for (const h of hs.slice(0, 5)) console.log(`    行 ${h.line}: ${h.preview}`);
      if (hs.length > 5) console.log(`    …另有 ${hs.length - 5} 处`);
    }
    console.log('');
  }
}

if (report.traceFindings.length) {
  console.log(`## trace 内命中（DOM 快照 / 网络记录）\n`);
  for (const t of report.traceFindings) {
    console.log(`### ${t.file}（${human(t.size)}，${t.count} 处）`);
    if (!t.count) { console.log('  未匹配到模式化密钥，但 trace 仍含原始输入值与截图，不代表安全。\n'); continue; }
    const byRule = {};
    for (const h of t.hits) (byRule[h.label] ||= []).push(h);
    for (const [label, hs] of Object.entries(byRule)) {
      console.log(`- [${hs[0].severity.toUpperCase()}] ${label} × ${hs.length}  例: ${hs[0].preview}`);
    }
    console.log('');
  }
}

if (report.unmaskableAssets.length) {
  const tot = report.unmaskableAssets.reduce((a, f) => a + f.size, 0);
  console.log(`## 无法脱敏的资产\n`);
  console.log(`截图 ${report.unmaskableAssets.length} 张 / ${human(tot)} — 只能删除或人工逐张确认。\n`);
}

if (actions.length) {
  console.log(`## 已执行的处理\n`);
  for (const a of actions) console.log(`- ${a}`);
  console.log('');
} else if (report.summary.verdict !== 'CLEAN') {
  console.log(`## 处理建议\n`);
  console.log(`本次为只读扫描，未改动任何文件。可选处理：\n`);
  console.log('```bash');
  console.log(`node redact-scan.mjs "${dir}" --apply          # 改写事件流里的敏感值（留 .preredact.bak）`);
  if (report.traceFindings.length) console.log(`node redact-scan.mjs "${dir}" --strip-trace    # 删除未脱敏的 trace`);
  if (report.unmaskableAssets.length) console.log(`node redact-scan.mjs "${dir}" --strip-screens  # 删除原始截图`);
  console.log('```\n');
}

console.log(`> 提醒：本工具基于正则模式匹配，CLEAN 只代表"没匹配到已知模式"，不代表目录安全。`);
console.log(`> 生成的技能里绝不可引用字面密钥，一律用环境变量或占位符。\n`);

process.exit(report.summary.verdict === 'BLOCK' ? 3 : 0);
