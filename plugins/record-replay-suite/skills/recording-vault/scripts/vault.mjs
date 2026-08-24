#!/usr/bin/env node
/**
 * recording-vault — 录制资产库管理
 *
 * 上游引擎只管录，不管录完之后的事。一个 30 分钟浏览器录制几十 MB，
 * 桌面录制的 screens/ 更能堆到几百 MB，攒几周就没人知道里面是什么了。
 *
 * 本工具解决：录了哪些、各占多少、还有效吗、哪些含敏感资产、能不能删。
 *
 * 用法:
 *   node vault.mjs list [--json] [--sort size|date|name]
 *   node vault.mjs show <slug>
 *   node vault.mjs stale [--days N]        列出 N 天未更新的录制（默认 30）
 *   node vault.mjs archive <slug> [--to <dir>]   打包为 tar.gz 后删除原目录
 *   node vault.mjs purge <slug> [--yes]    删除（默认走系统废纸篓，失败才提示）
 *   node vault.mjs prune-trace <slug>      只删 trace-*.zip，保留事件流
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const ROOT = path.join(os.homedir(), '.agents', 'recordings');
const argv = process.argv.slice(2);
const cmd = argv[0];
const AS_JSON = argv.includes('--json');

function flag(name, def = null) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
}

function human(b) {
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0, n = b;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)}${u[i]}`;
}

function dirStat(d) {
  let bytes = 0, files = 0, newest = 0;
  const stack = [d];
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
      bytes += st.size; files++;
      if (st.mtimeMs > newest) newest = st.mtimeMs;
    }
  }
  return { bytes, files, newest };
}

function countLines(f) {
  try {
    const s = fs.readFileSync(f, 'utf8');
    return s.split('\n').filter((l) => l.trim()).length;
  } catch { return 0; }
}

/* ---------- 采集单个录制的画像 ---------- */
function profile(slug) {
  const d = path.join(ROOT, slug);
  if (!fs.existsSync(d)) return null;

  const { bytes, files, newest } = dirStat(d);
  const rec = {
    slug, dir: d, bytes, files,
    updatedAt: newest ? new Date(newest).toISOString() : null,
    mode: [], status: null, endReason: null, durationSeconds: null,
    domEvents: 0, actionEvents: 0, totalEvents: 0,
    traceChunks: 0, traceBytes: 0,
    screenshots: 0, screenBytes: 0,
    hasBackups: false, sensitivity: 'low', notes: [],
  };

  // session.json
  const sp = path.join(d, 'session.json');
  if (fs.existsSync(sp)) {
    try {
      const s = JSON.parse(fs.readFileSync(sp, 'utf8'));
      rec.status = s.status ?? null;
      rec.endReason = s.endReason ?? null;
      rec.durationSeconds = s.durationSeconds ?? null;
    } catch { rec.notes.push('session.json 解析失败'); }
  } else {
    rec.notes.push('缺 session.json（可能被丢弃或从未正常启动）');
  }

  // 浏览器事件流
  const ep = path.join(d, 'events.jsonl');
  if (fs.existsSync(ep)) {
    rec.mode.push('browser');
    const raw = fs.readFileSync(ep, 'utf8').split('\n').filter((l) => l.trim());
    rec.totalEvents += raw.length;
    for (const l of raw) {
      try { if (JSON.parse(l).kind === 'dom') rec.domEvents++; } catch {}
    }
  }

  // 桌面事件流（可能分段）
  let deskLines = 0;
  for (const f of fs.existsSync(d) ? fs.readdirSync(d) : []) {
    if (/^desktop-events(-part\d+)?\.jsonl$/.test(f)) {
      if (!rec.mode.includes('desktop')) rec.mode.push('desktop');
      const n = countLines(path.join(d, f));
      deskLines += n;
    }
    if (/\.bak$/.test(f) || /\.preredact\.bak$/.test(f)) rec.hasBackups = true;
    if (/^trace-\d+\.zip$/.test(f)) {
      rec.traceChunks++;
      try { rec.traceBytes += fs.statSync(path.join(d, f)).size; } catch {}
    }
  }
  rec.actionEvents = deskLines;
  rec.totalEvents += deskLines;

  // 截图
  const sd = path.join(d, 'screens');
  if (fs.existsSync(sd)) {
    for (const f of fs.readdirSync(sd)) {
      if (/\.(jpe?g|png|webp)$/i.test(f)) {
        rec.screenshots++;
        try { rec.screenBytes += fs.statSync(path.join(sd, f)).size; } catch {}
      }
    }
  }

  // 敏感度分级：桌面事件流零脱敏、trace 未脱敏、截图原始 —— 任一存在即 high
  if (rec.mode.includes('desktop') || rec.traceChunks > 0 || rec.screenshots > 0) {
    rec.sensitivity = 'high';
  } else if (rec.mode.includes('browser')) {
    rec.sensitivity = 'medium';
  }

  // 可用性判断：按内容而非 endReason
  const effective = rec.domEvents + rec.actionEvents;
  if (rec.status === 'discarded') {
    rec.usable = false;
    rec.notes.push('用户已丢弃，禁止据此生成技能');
  } else if (rec.status === 'recording') {
    rec.usable = null;
    rec.notes.push('仍在录制中');
  } else if (effective < 3) {
    rec.usable = false;
    rec.notes.push(`有效动作仅 ${effective} 个，按内容判定为取消/空录`);
  } else {
    rec.usable = true;
  }

  // 可回收空间
  rec.reclaimable = rec.traceBytes + rec.screenBytes;
  return rec;
}

function listAll() {
  if (!fs.existsSync(ROOT)) return [];
  return fs.readdirSync(ROOT)
    .filter((f) => !f.startsWith('.')) // 跳过 .lock / .browser-profile / .desktop-lock
    .filter((f) => { try { return fs.statSync(path.join(ROOT, f)).isDirectory(); } catch { return false; } })
    .map(profile)
    .filter(Boolean);
}

const SENS_TAG = { high: '高敏感', medium: '中敏感', low: '低' };
const USABLE_TAG = { true: '可用', false: '不可用', null: '进行中' };

/* ---------- 命令 ---------- */
function cmdList() {
  const recs = listAll();
  const sort = flag('--sort', 'date');
  recs.sort((a, b) =>
    sort === 'size' ? b.bytes - a.bytes
      : sort === 'name' ? a.slug.localeCompare(b.slug)
        : String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
  );

  if (AS_JSON) {
    const total = recs.reduce((a, r) => a + r.bytes, 0);
    const reclaim = recs.reduce((a, r) => a + r.reclaimable, 0);
    console.log(JSON.stringify({ root: ROOT, count: recs.length, totalBytes: total, reclaimableBytes: reclaim, recordings: recs }, null, 2));
    return;
  }

  if (!recs.length) {
    console.log(`\n录制库为空：${ROOT}\n`);
    // 全局资产仍需报告
    reportGlobals();
    return;
  }

  const total = recs.reduce((a, r) => a + r.bytes, 0);
  const reclaim = recs.reduce((a, r) => a + r.reclaimable, 0);

  console.log(`\n# 录制资产库\n`);
  console.log(`位置: ${ROOT}`);
  console.log(`共 ${recs.length} 个录制 / ${human(total)}，其中可回收（trace + 截图）${human(reclaim)}\n`);

  console.log('| 名称 | 模式 | 状态 | 动作数 | 体积 | 可回收 | 敏感 | 可用 | 更新时间 |');
  console.log('|---|---|---|---|---|---|---|---|---|');
  for (const r of recs) {
    const acts = r.domEvents + r.actionEvents;
    const date = r.updatedAt ? r.updatedAt.slice(0, 16).replace('T', ' ') : '—';
    console.log(`| ${r.slug} | ${r.mode.join('+') || '—'} | ${r.status || '—'} | ${acts} | ${human(r.bytes)} | ${r.reclaimable ? human(r.reclaimable) : '—'} | ${SENS_TAG[r.sensitivity]} | ${USABLE_TAG[String(r.usable)]} | ${date} |`);
  }
  console.log('');

  const bad = recs.filter((r) => r.usable === false);
  if (bad.length) {
    console.log(`## 不可用录制（建议清理）\n`);
    for (const r of bad) console.log(`- **${r.slug}**（${human(r.bytes)}）— ${r.notes.join('；')}`);
    console.log('');
  }

  const hi = recs.filter((r) => r.sensitivity === 'high');
  if (hi.length) {
    console.log(`## 高敏感录制（含未脱敏资产）\n`);
    for (const r of hi) {
      const parts = [];
      if (r.mode.includes('desktop')) parts.push('桌面事件流零脱敏');
      if (r.traceChunks) parts.push(`${r.traceChunks} 个未脱敏 trace（${human(r.traceBytes)}）`);
      if (r.screenshots) parts.push(`${r.screenshots} 张原始截图（${human(r.screenBytes)}）`);
      console.log(`- **${r.slug}** — ${parts.join('；')}`);
    }
    console.log(`\n建议先跑 recording-redact 审查，再决定保留还是清理。\n`);
  }

  reportGlobals();
}

function reportGlobals() {
  const prof = path.join(ROOT, '.browser-profile');
  if (fs.existsSync(prof)) {
    const s = dirStat(prof);
    console.log(`## 全局资产\n`);
    console.log(`- \`.browser-profile\`（${s.files} 文件 / ${human(s.bytes)}）— **活的登录态**：cookie + localStorage，等同明文凭据。`);
    console.log(`  任何复用它的回放技能都带着用户登录态在跑。绝不可提交、分享或未加密备份。`);
    const lock = path.join(ROOT, '.lock');
    const dlock = path.join(ROOT, '.desktop-lock');
    if (fs.existsSync(lock)) {
      let info = '';
      try { info = ` → ${fs.readFileSync(lock, 'utf8').trim()}`; } catch {}
      console.log(`- \`.lock\` 存在${info} — 有浏览器录制持锁；若无录制在跑说明是残留锁。`);
    }
    if (fs.existsSync(dlock)) console.log(`- \`.desktop-lock\` 存在 — 有桌面录制持锁。`);
    console.log('');
  }
}

function cmdShow() {
  const slug = argv[1];
  if (!slug || slug.startsWith('--')) { console.error('用法: node vault.mjs show <slug>'); process.exit(1); }
  const r = profile(slug);
  if (!r) { console.error(`录制不存在: ${path.join(ROOT, slug)}`); process.exit(1); }
  if (AS_JSON) { console.log(JSON.stringify(r, null, 2)); return; }

  console.log(`\n# 录制详情: ${r.slug}\n`);
  console.log(`目录: ${r.dir}`);
  console.log(`模式: ${r.mode.join(' + ') || '未识别'}`);
  console.log(`状态: ${r.status || '未知'}${r.endReason ? `（endReason: ${r.endReason}）` : ''}`);
  if (r.durationSeconds != null) console.log(`时长: ${r.durationSeconds} 秒`);
  console.log(`更新: ${r.updatedAt || '—'}`);
  console.log(`\n## 内容规模\n`);
  console.log(`- 文件数: ${r.files}，总体积: ${human(r.bytes)}`);
  console.log(`- 事件总数: ${r.totalEvents}`);
  if (r.domEvents) console.log(`- 浏览器 DOM 动作: ${r.domEvents}`);
  if (r.actionEvents) console.log(`- 桌面事件行: ${r.actionEvents}`);
  if (r.traceChunks) console.log(`- trace 分片: ${r.traceChunks} 个 / ${human(r.traceBytes)} **（未脱敏）**`);
  if (r.screenshots) console.log(`- 截图: ${r.screenshots} 张 / ${human(r.screenBytes)} **（未脱敏）**`);
  if (r.hasBackups) console.log(`- 含 .bak 备份文件（重录归档或脱敏备份）`);
  console.log(`\n## 判定\n`);
  console.log(`- 可用性: **${USABLE_TAG[String(r.usable)]}**`);
  console.log(`- 敏感等级: **${SENS_TAG[r.sensitivity]}**`);
  console.log(`- 可回收空间: ${r.reclaimable ? human(r.reclaimable) : '无'}`);
  if (r.notes.length) { console.log(`\n备注:`); for (const n of r.notes) console.log(`- ${n}`); }
  console.log('');
}

function cmdStale() {
  const days = Number(flag('--days', '30'));
  const cutoff = Date.now() - days * 86400000;
  const recs = listAll().filter((r) => r.updatedAt && new Date(r.updatedAt).getTime() < cutoff);
  if (AS_JSON) { console.log(JSON.stringify({ days, count: recs.length, recordings: recs }, null, 2)); return; }
  if (!recs.length) { console.log(`\n没有超过 ${days} 天未更新的录制。\n`); return; }
  const total = recs.reduce((a, r) => a + r.bytes, 0);
  console.log(`\n# 超过 ${days} 天未更新的录制（${recs.length} 个 / ${human(total)}）\n`);
  for (const r of recs) {
    console.log(`- **${r.slug}** — ${human(r.bytes)}，更新于 ${r.updatedAt.slice(0, 10)}，${SENS_TAG[r.sensitivity]}，${USABLE_TAG[String(r.usable)]}`);
  }
  console.log(`\n这是只读列表，未删除任何内容。确认后可逐个 archive 或 purge。\n`);
}

function cmdPruneTrace() {
  const slug = argv[1];
  if (!slug || slug.startsWith('--')) { console.error('用法: node vault.mjs prune-trace <slug>'); process.exit(1); }
  const d = path.join(ROOT, slug);
  if (!fs.existsSync(d)) { console.error(`录制不存在: ${d}`); process.exit(1); }
  let n = 0, bytes = 0;
  for (const f of fs.readdirSync(d)) {
    if (/^trace-\d+\.zip$/.test(f)) {
      const p = path.join(d, f);
      try { bytes += fs.statSync(p).size; fs.rmSync(p); n++; } catch {}
    }
  }
  console.log(n ? `已删除 ${n} 个 trace 分片，释放 ${human(bytes)}。事件流与截图保留。`
                : '没有找到 trace 分片。');
}

function cmdArchive() {
  const slug = argv[1];
  if (!slug || slug.startsWith('--')) { console.error('用法: node vault.mjs archive <slug> [--to <dir>]'); process.exit(1); }
  const d = path.join(ROOT, slug);
  if (!fs.existsSync(d)) { console.error(`录制不存在: ${d}`); process.exit(1); }
  const to = (flag('--to') || path.join(os.homedir(), '.agents', 'recordings-archive')).replace(/^~/, os.homedir());
  fs.mkdirSync(to, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10);
  const out = path.join(to, `${slug}-${stamp}.tar.gz`);
  const r = spawnSync('tar', ['-czf', out, '-C', ROOT, slug], { stdio: 'inherit' });
  if (r.status !== 0) { console.error('打包失败，原目录未删除。'); process.exit(1); }
  const size = fs.statSync(out).size;
  console.log(`已打包: ${out}（${human(size)}）`);
  console.log(`原目录仍在 ${d} —— 确认压缩包可用后再手动删除，或跑：node vault.mjs purge ${slug}`);
  console.log(`\n⚠️ 归档包同样含未脱敏内容，按敏感数据保管，不要放进云同步目录。`);
}

function cmdPurge() {
  const slug = argv[1];
  if (!slug || slug.startsWith('--')) { console.error('用法: node vault.mjs purge <slug> [--yes]'); process.exit(1); }
  const d = path.join(ROOT, slug);
  if (!fs.existsSync(d)) { console.error(`录制不存在: ${d}`); process.exit(1); }
  const r = profile(slug);

  if (!argv.includes('--yes')) {
    console.log(`\n⚠️ 即将删除录制 **${slug}**\n`);
    console.log(`  目录: ${d}`);
    console.log(`  体积: ${human(r.bytes)}（${r.files} 个文件）`);
    console.log(`  内容: ${r.mode.join('+') || '未识别'}，${r.domEvents + r.actionEvents} 个动作`);
    if (r.traceChunks) console.log(`        ${r.traceChunks} 个 trace / ${human(r.traceBytes)}`);
    if (r.screenshots) console.log(`        ${r.screenshots} 张截图 / ${human(r.screenBytes)}`);
    console.log(`\n此操作不可撤销（会尽量走系统废纸篓）。确认请加 --yes 重跑。\n`);
    process.exit(0);
  }

  // 优先走废纸篓。本机实测 fallback 顺序（macOS）：
  //   /usr/bin/trash → ✓ 成功（系统自带，走废纸篓）
  //   osascript Finder → 沙箱权限违例 (-10004) 失败
  //   gio → 不存在
  let trashed = false;
  if (process.platform === 'darwin') {
    trashed = spawnSync('/usr/bin/trash', [d], { stdio: 'ignore' }).status === 0;
    if (!trashed) {
      const esc = d.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      trashed = spawnSync('osascript', ['-e', `tell application "Finder" to delete POSIX file "${esc}"`], { stdio: 'ignore' }).status === 0;
    }
  } else if (spawnSync('which', ['gio'], { stdio: 'ignore' }).status === 0) {
    trashed = spawnSync('gio', ['trash', d], { stdio: 'ignore' }).status === 0;
  }
  if (trashed) { console.log(`已移入废纸篓: ${slug}（释放 ${human(r.bytes)}）`); return; }

  console.log(`废纸篓不可用。如确定要永久删除，手动执行：`);
  console.log(`  rm -rf "${d}"`);
  process.exit(2);
}

/* ---------- 路由 ---------- */
switch (cmd) {
  case 'list': cmdList(); break;
  case 'show': cmdShow(); break;
  case 'stale': cmdStale(); break;
  case 'prune-trace': cmdPruneTrace(); break;
  case 'archive': cmdArchive(); break;
  case 'purge': cmdPurge(); break;
  default:
    console.log(`录制资产库管理

用法:
  node vault.mjs list [--json] [--sort size|date|name]
  node vault.mjs show <slug> [--json]
  node vault.mjs stale [--days N]
  node vault.mjs prune-trace <slug>
  node vault.mjs archive <slug> [--to <dir>]
  node vault.mjs purge <slug> [--yes]

库位置: ${ROOT}`);
    process.exit(cmd ? 1 : 0);
}
