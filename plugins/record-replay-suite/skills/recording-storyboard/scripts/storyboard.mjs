#!/usr/bin/env node
/**
 * recording-storyboard — 录制 → 单文件离线 HTML 故事板
 *
 * 上游 summarize 只出 markdown 时间线，看不到画面，也看不到每步有哪些
 * 选择器候选可用。生成技能时需要在"这一步点了什么"和"用哪个选择器最稳"
 * 之间反复对照，纯文本很吃力。
 *
 * 产物是单个 .html：截图 base64 内嵌，零外部依赖，双击即开，可离线归档。
 *
 * 用法:
 *   node storyboard.mjs <录制目录> [-o <输出.html>] [--max-shots N] [--no-shots]
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const argv = process.argv.slice(2);
let dir = argv.find((a) => !a.startsWith('-'));
if (!dir) {
  console.error('用法: node storyboard.mjs <录制目录> [-o out.html] [--max-shots N] [--no-shots]');
  process.exit(1);
}
dir = dir.replace(/^~/, os.homedir());
if (!fs.existsSync(dir)) { console.error(`目录不存在: ${dir}`); process.exit(1); }

const oi = argv.indexOf('-o');
const NO_SHOTS = argv.includes('--no-shots');
const mi = argv.indexOf('--max-shots');
const MAX_SHOTS = mi >= 0 && argv[mi + 1] ? Number(argv[mi + 1]) : 40;
const slug = path.basename(dir.replace(/\/+$/, ''));
const outPath = (oi >= 0 && argv[oi + 1] ? argv[oi + 1] : path.join(dir, `storyboard-${slug}.html`)).replace(/^~/, os.homedir());

/* ---------- 读取证据 ---------- */
function readJsonl(f) {
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.trim())
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

let session = {};
const sp = path.join(dir, 'session.json');
if (fs.existsSync(sp)) { try { session = JSON.parse(fs.readFileSync(sp, 'utf8')); } catch {} }

const browserEvents = readJsonl(path.join(dir, 'events.jsonl'));

// 桌面事件流可能分段，按 part 序号合并
const deskFiles = fs.readdirSync(dir)
  .filter((f) => /^desktop-events(-part(\d+))?\.jsonl$/.test(f))
  .sort((a, b) => {
    const na = Number((a.match(/part(\d+)/) || [0, 0])[1]);
    const nb = Number((b.match(/part(\d+)/) || [0, 0])[1]);
    return na - nb;
  });
const desktopEvents = deskFiles.flatMap((f) => readJsonl(path.join(dir, f)));

const mode = [];
if (browserEvents.length) mode.push('browser');
if (desktopEvents.length) mode.push('desktop');

/* ---------- 敏感值遮蔽（故事板可能被分享，必须自带防护） ---------- */
const SECRET_RES = [
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAKID[0-9A-Za-z]{13,40}\b/g,
  /\bLTAI[0-9A-Za-z]{12,24}\b/g,
  /\bgh[pousr]_[0-9A-Za-z]{16,255}\b/g,
  /\bsk-[0-9A-Za-z_-]{20,}\b/g,
  /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\bBearer\s+[0-9A-Za-z._~+/-]{16,}={0,2}/g,
  /\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/g,
  /\b(?:62|4\d|5[1-5]|35)\d{13,17}\b/g,
  /(?<!\d)1[3-9]\d{9}(?!\d)/g,
  /\b(?:mysql|postgres(?:ql)?|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s:@/]+:[^\s@/]+@[^\s"']+/gi,
  /\bhttps?:\/\/[^\s:@/]+:[^\s@/]{3,}@[^\s"']+/g,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g,
];
let maskedCount = 0;
function scrub(s) {
  if (s == null) return '';
  let v = String(s);
  for (const re of SECRET_RES) {
    re.lastIndex = 0;
    v = v.replace(re, () => { maskedCount++; return '[已遮蔽]'; });
  }
  return v;
}
const esc = (s) => scrub(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/* ---------- 浏览器事件 → 步骤 ---------- */
const SELECTOR_ORDER = ['testId', 'role', 'id', 'nameAttr', 'text', 'css'];
const SEL_LABEL = { testId: 'testId', role: 'role+name', id: 'id', nameAttr: 'name', text: 'text', css: 'css' };
const SEL_QUALITY = { testId: 'best', role: 'best', id: 'good', nameAttr: 'good', text: 'ok', css: 'weak' };

function selectorCandidates(target) {
  const sels = target?.selectors || {};
  const out = [];
  for (const k of SELECTOR_ORDER) {
    if (!sels[k]) continue;
    let v = sels[k];
    if (k === 'role' && typeof v === 'object') v = `${v.role}${v.name ? ` / "${v.name}"` : ''}`;
    out.push({ kind: k, label: SEL_LABEL[k], quality: SEL_QUALITY[k], value: String(v) });
  }
  return out;
}

// 按导航切阶段——上游文档明确说导航天然分段工作流
const stages = [];
let stage = null;
function newStage(title, url, t) {
  stage = { title, url, t, steps: [] };
  stages.push(stage);
  return stage;
}

const NOISE = new Set(['scroll', 'selection', 'rate_limited', 'oversized_event_dropped',
  'control_panel_opened', 'control_panel_failed', 'rr_pause_clicked', 'rr_stop_clicked', 'stop_button', 'stopping']);

const ACTION_LABEL = {
  input: '输入', key: '按键', submit: '提交表单', toggle: '切换', select: '下拉选择',
  copy: '复制', paste: '粘贴', file_chosen: '选择文件', dialog: '对话框',
  download: '下载', navigated: '导航', page_opened: '新标签页', page_closed: '关闭标签页',
  paused: '⏸ 暂停', resumed: '▶ 继续', started: '开始录制',
};

for (const e of browserEvents) {
  if (NOISE.has(e.type)) continue;

  if (e.kind === 'page' && (e.type === 'navigated' || e.type === 'page_opened')) {
    let host = e.url || '';
    try { const u = new URL(e.url); host = u.host + u.pathname; } catch {}
    // 当前阶段还没有任何动作时，直接改写它的标题，不另开空阶段
    if (stage && stage.steps.length === 0) {
      stage.title = host || stage.title;
      stage.url = e.url || stage.url;
      stage.t = e.t;
    } else {
      newStage(host || '(未知页面)', e.url, e.t);
    }
    continue;
  }
  if (!stage) newStage(session.startUrl ? String(session.startUrl) : '起始', session.startUrl, 0);

  if (e.type === 'paused' || e.type === 'resumed') {
    stage.steps.push({ marker: true, label: ACTION_LABEL[e.type], t: e.t, seq: e.seq });
    continue;
  }
  if (e.kind !== 'dom' && !['dialog', 'download', 'file_chosen'].includes(e.type)) continue;

  const step = {
    seq: e.seq, t: e.t,
    action: ACTION_LABEL[e.type] || e.type,
    rawType: e.type,
    pageLevel: e.kind === 'page',
    url: e.kind === 'page' ? (e.url || null) : null,
    masked: !!e.masked,
    value: e.value != null ? String(e.value) : (e.text != null ? String(e.text) : null),
    tag: e.target?.tag || null,
    candidates: selectorCandidates(e.target),
  };
  if (e.type === 'paste') step.value = `（粘贴 ${e.length ?? '?'} 字符，内容未记录）`;
  stage.steps.push(step);
}

/* ---------- 桌面事件 → 步骤（按活动窗口切段） ---------- */
const deskStages = [];
let ds = null;
const shotsUsed = [];
const axByForSeq = new Map();
for (const e of desktopEvents) if (e.type === 'target' && e.forSeq != null) axByForSeq.set(e.forSeq, e);

let typingBuf = null;
function flushTyping() {
  if (typingBuf && ds) {
    ds.steps.push({ action: '输入', value: typingBuf.text, t: typingBuf.t, seq: typingBuf.seq, keys: true });
  }
  typingBuf = null;
}

for (const e of desktopEvents) {
  if (e.type === 'target') continue;

  if (e.type === 'window' || e.type === 'window_changed') {
    flushTyping();
    ds = { title: e.title || e.app || '(未知窗口)', app: e.app || null, t: e.t, steps: [] };
    deskStages.push(ds);
    continue;
  }
  if (!ds) { ds = { title: '(起始窗口)', t: 0, steps: [] }; deskStages.push(ds); }

  if (e.type === 'keys' || e.type === 'type' || e.type === 'key') {
    const text = e.text ?? e.keys ?? e.key ?? '';
    if (typingBuf) typingBuf.text += text;
    else typingBuf = { text: String(text), t: e.t, seq: e.seq };
    continue;
  }
  flushTyping();

  if (e.type === 'click' || e.type === 'mousedown' || e.type === 'doubleclick') {
    const ax = axByForSeq.get(e.seq);
    let shot = null;
    if (!NO_SHOTS && e.screenshot && shotsUsed.length < MAX_SHOTS) {
      const p = path.isAbsolute(e.screenshot) ? e.screenshot : path.join(dir, e.screenshot);
      if (fs.existsSync(p)) {
        try {
          const b = fs.readFileSync(p);
          if (b.length < 1_500_000) {
            const ext = path.extname(p).toLowerCase() === '.png' ? 'png' : 'jpeg';
            shot = `data:image/${ext};base64,${b.toString('base64')}`;
            shotsUsed.push(p);
          }
        } catch {}
      }
    }
    ds.steps.push({
      action: e.type === 'doubleclick' ? '双击' : '点击',
      t: e.t, seq: e.seq,
      coord: (e.x != null && e.y != null) ? `${e.x}, ${e.y}` : null,
      ax: ax ? [ax.role, ax.title || ax.description || ax.value].filter(Boolean).join(' ') : null,
      shot,
    });
    continue;
  }
  if (e.type === 'scroll') continue;
  ds.steps.push({ action: e.type, t: e.t, seq: e.seq, value: e.text ?? null });
}
flushTyping();

// 没有 screenshot 字段时，兜底按顺序取 screens/ 里的图
if (!NO_SHOTS && !shotsUsed.length) {
  const sd = path.join(dir, 'screens');
  if (fs.existsSync(sd)) {
    const imgs = fs.readdirSync(sd).filter((f) => /\.(jpe?g|png)$/i.test(f)).sort();
    const clicks = deskStages.flatMap((s) => s.steps).filter((s) => s.action === '点击' || s.action === '双击');
    for (let i = 0; i < Math.min(imgs.length, clicks.length, MAX_SHOTS); i++) {
      try {
        const p = path.join(sd, imgs[i]);
        const b = fs.readFileSync(p);
        if (b.length < 1_500_000) {
          const ext = path.extname(p).toLowerCase() === '.png' ? 'png' : 'jpeg';
          clicks[i].shot = `data:image/${ext};base64,${b.toString('base64')}`;
          shotsUsed.push(p);
        }
      } catch {}
    }
  }
}

/* ---------- 统计 ---------- */
const domCount = browserEvents.filter((e) => e.kind === 'dom').length;
const effective = domCount + desktopEvents.filter((e) => !['target', 'window', 'window_changed'].includes(e.type)).length;
const traceChunks = fs.readdirSync(dir).filter((f) => /^trace-\d+\.zip$/.test(f));
const screensDir = path.join(dir, 'screens');
const screenCount = fs.existsSync(screensDir)
  ? fs.readdirSync(screensDir).filter((f) => /\.(jpe?g|png|webp)$/i.test(f)).length : 0;

const usable = session.status === 'discarded' ? false : effective >= 3;
const fmtT = (ms) => {
  const s = Math.floor((ms || 0) / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

/* ---------- 渲染 HTML（浅色、零依赖、内联 SVG） ---------- */
function renderCandidates(cands) {
  if (!cands || !cands.length) return '<div class="nosel">无选择器候选 — 只能靠坐标或上下文定位</div>';
  return `<div class="sels">${cands.map((c, i) => `
    <div class="sel ${c.quality}${i === 0 ? ' pick' : ''}">
      <span class="sk">${esc(c.label)}</span>
      <code>${esc(c.value)}</code>
      ${i === 0 ? '<span class="badge">首选</span>' : ''}
    </div>`).join('')}</div>`;
}

function renderBrowserStep(s) {
  if (s.marker) return `<li class="step marker"><span class="t">${fmtT(s.t)}</span><span class="mk">${esc(s.label)}</span></li>`;
  const val = s.value != null && s.value !== ''
    ? `<div class="val ${s.masked ? 'masked' : ''}">${s.masked ? '已由录制器遮蔽' : esc(s.value)}</div>` : '';
  // 页面级事件（下载、对话框）本身没有元素目标，不该报"无选择器"
  const selBlock = s.pageLevel
    ? (s.url ? `<div class="coord">${esc(s.url)}</div>` : '')
    : renderCandidates(s.candidates);
  return `<li class="step">
    <span class="t">${fmtT(s.t)}</span>
    <div class="body">
      <div class="hd"><span class="act">${esc(s.action)}</span>${s.tag ? `<span class="tag">&lt;${esc(s.tag)}&gt;</span>` : ''}<span class="seq">#${s.seq}</span></div>
      ${val}
      ${selBlock}
    </div>
  </li>`;
}

function renderDeskStep(s) {
  const bits = [];
  if (s.ax) bits.push(`<div class="ax">语义目标：<code>${esc(s.ax)}</code></div>`);
  if (s.coord) bits.push(`<div class="coord">坐标 ${esc(s.coord)}${s.ax ? '' : ' — 无语义目标，回放稳定性差'}</div>`);
  if (s.value) bits.push(`<div class="val${s.keys ? ' keys' : ''}">${esc(s.value)}</div>`);
  const shot = s.shot ? `<div class="shot"><img src="${s.shot}" alt="点击瞬间截图" loading="lazy"></div>` : '';
  return `<li class="step">
    <span class="t">${fmtT(s.t)}</span>
    <div class="body">
      <div class="hd"><span class="act">${esc(s.action)}</span><span class="seq">#${s.seq}</span></div>
      ${bits.join('')}
      ${shot}
    </div>
  </li>`;
}

// 丢掉完全没有动作的阶段（典型是最后一次导航之后就结束了录制）
const visibleStages = stages.filter((s) => s.steps.length > 0);

const browserHtml = visibleStages.length ? visibleStages.map((st, i) => `
  <section class="stage">
    <h3><span class="idx">阶段 ${i + 1}</span> ${esc(st.title)}</h3>
    ${st.url ? `<div class="url">${esc(st.url)}</div>` : ''}
    <ol class="steps">${st.steps.map(renderBrowserStep).join('')}</ol>
  </section>`).join('') : '';

const visibleDesk = deskStages.filter((s) => s.steps.length > 0);

const desktopHtml = visibleDesk.length ? visibleDesk.map((st, i) => `
  <section class="stage">
    <h3><span class="idx">窗口 ${i + 1}</span> ${esc(st.title)}</h3>
    <ol class="steps">${st.steps.map(renderDeskStep).join('')}</ol>
  </section>`).join('') : '';

const warnings = [];
if (!usable) warnings.push(session.status === 'discarded'
  ? '本次录制已被用户<strong>丢弃</strong>，禁止据此生成技能。'
  : `有效动作仅 ${effective} 个，按内容判定为取消或空录，不应据此生成技能。`);
if (mode.includes('desktop')) warnings.push('桌面事件流<strong>没有任何脱敏</strong>，原始 <code>desktop-events.jsonl</code> 中每个按键都是明文。');
if (traceChunks.length) warnings.push(`存在 ${traceChunks.length} 个 <code>trace-*.zip</code>，其 DOM 快照与截图<strong>完全未脱敏</strong>。`);
if (screenCount) warnings.push(`<code>screens/</code> 下 ${screenCount} 张原始截图无法脱敏，只能删除或人工确认。`);
if (maskedCount) warnings.push(`本故事板已自动遮蔽 ${maskedCount} 处疑似敏感值（显示为 <code>[已遮蔽]</code>），但<strong>不保证完全</strong>。`);

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>录制故事板 · ${esc(slug)}</title>
<style>
:root{
  --bg:#f7f8fa; --card:#fff; --bd:#e4e7ec; --tx:#1f2733; --tx2:#5b6577; --tx3:#8b94a6;
  --ac:#185FA5; --ac-sf:#eef4fb; --ok:#0f7b53; --ok-sf:#e9f6f0;
  --wn:#a35a00; --wn-sf:#fdf3e5; --er:#b3261e; --er-sf:#fdecea;
  --mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--tx);
  font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif}
.wrap{max-width:1080px;margin:0 auto;padding:32px 24px 64px}
header{margin-bottom:24px}
h1{font-size:22px;font-weight:650;margin:0 0 6px;letter-spacing:-.01em}
.sub{color:var(--tx2);font-size:13px;font-family:var(--mono);word-break:break-all}
.meta{display:flex;flex-wrap:wrap;gap:10px;margin-top:18px}
.chip{background:var(--card);border:1px solid var(--bd);border-radius:8px;padding:9px 13px;min-width:96px}
.chip .k{font-size:11px;color:var(--tx3);text-transform:uppercase;letter-spacing:.05em}
.chip .v{font-size:16px;font-weight:600;margin-top:2px}
.chip.ok .v{color:var(--ok)} .chip.bad .v{color:var(--er)}
.warn{background:var(--wn-sf);border:1px solid #f0d9b0;border-left:3px solid var(--wn);
  border-radius:8px;padding:14px 16px;margin:22px 0}
.warn h2{font-size:13px;margin:0 0 8px;color:var(--wn);font-weight:650}
.warn ul{margin:0;padding-left:20px;color:#6b4a10}
.warn li{margin:4px 0}
.warn code{background:#fff;border:1px solid #f0d9b0;border-radius:4px;padding:1px 5px;font-family:var(--mono);font-size:12px}
h2.sec{font-size:15px;font-weight:650;margin:32px 0 14px;padding-bottom:8px;border-bottom:1px solid var(--bd)}
.stage{background:var(--card);border:1px solid var(--bd);border-radius:10px;padding:18px 20px;margin-bottom:14px}
.stage h3{font-size:14px;font-weight:600;margin:0 0 4px;display:flex;align-items:center;gap:9px}
.idx{background:var(--ac-sf);color:var(--ac);font-size:11px;font-weight:650;
  padding:3px 8px;border-radius:5px;white-space:nowrap}
.url{font-family:var(--mono);font-size:11.5px;color:var(--tx3);margin-bottom:12px;word-break:break-all}
.steps{list-style:none;margin:0;padding:0}
.step{display:flex;gap:14px;padding:12px 0;border-top:1px solid #f0f2f5}
.step:first-child{border-top:none}
.t{font-family:var(--mono);font-size:11.5px;color:var(--tx3);flex-shrink:0;width:44px;padding-top:2px}
.body{flex:1;min-width:0}
.hd{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.act{font-weight:600;font-size:13px}
.tag,.seq{font-family:var(--mono);font-size:11px;color:var(--tx3)}
.tag{background:#f1f3f6;padding:1px 6px;border-radius:4px}
.val{margin-top:6px;background:#f7f9fc;border:1px solid #eaeef4;border-left:2px solid var(--ac);
  border-radius:5px;padding:7px 10px;font-family:var(--mono);font-size:12px;
  word-break:break-all;white-space:pre-wrap;max-height:180px;overflow:auto}
.val.masked{color:var(--tx3);font-style:italic;border-left-color:var(--tx3)}
.val.keys{border-left-color:var(--wn)}
.sels{margin-top:8px;display:flex;flex-direction:column;gap:4px}
.sel{display:flex;align-items:center;gap:8px;font-size:12px;padding:4px 8px;border-radius:5px;background:#fafbfc;border:1px solid #f0f2f5}
.sel.pick{background:var(--ok-sf);border-color:#c9e6d8}
.sk{font-size:10.5px;font-weight:650;text-transform:uppercase;letter-spacing:.04em;
  color:var(--tx3);flex-shrink:0;width:62px}
.sel.best .sk{color:var(--ok)} .sel.weak .sk{color:var(--er)}
.sel code{font-family:var(--mono);font-size:11.5px;color:var(--tx);word-break:break-all;flex:1}
.badge{background:var(--ok);color:#fff;font-size:10px;font-weight:650;padding:1px 6px;border-radius:4px;flex-shrink:0}
.nosel{margin-top:8px;font-size:12px;color:var(--er);background:var(--er-sf);
  border:1px solid #f5d3d0;border-radius:5px;padding:5px 9px}
.ax{margin-top:6px;font-size:12px;color:var(--ok)}
.ax code{font-family:var(--mono);background:var(--ok-sf);border:1px solid #c9e6d8;
  border-radius:4px;padding:1px 6px;font-size:11.5px}
.coord{margin-top:5px;font-family:var(--mono);font-size:11.5px;color:var(--tx3)}
.shot{margin-top:9px}
.shot img{max-width:100%;border:1px solid var(--bd);border-radius:6px;display:block;cursor:zoom-in}
.shot img.zoom{position:fixed;inset:16px;z-index:99;max-width:none;width:calc(100% - 32px);
  height:calc(100% - 32px);object-fit:contain;background:rgba(20,24,31,.94);cursor:zoom-out;padding:16px}
.marker .mk{color:var(--wn);font-weight:600;font-size:12.5px}
.empty{color:var(--tx3);font-size:12.5px;font-style:italic}
footer{margin-top:36px;padding-top:16px;border-top:1px solid var(--bd);
  color:var(--tx3);font-size:11.5px;line-height:1.7}
.legend{display:flex;flex-wrap:wrap;gap:14px;margin:10px 0 0;font-size:11.5px;color:var(--tx2)}
.legend span{display:flex;align-items:center;gap:5px}
.dot{width:8px;height:8px;border-radius:50%;display:inline-block}
</style>
</head>
<body>
<div class="wrap">
<header>
  <h1>录制故事板 · ${esc(slug)}</h1>
  <div class="sub">${esc(dir)}</div>
  <div class="meta">
    <div class="chip"><div class="k">模式</div><div class="v">${mode.join(' + ') || '—'}</div></div>
    <div class="chip"><div class="k">状态</div><div class="v">${esc(session.status || '未知')}</div></div>
    <div class="chip"><div class="k">时长</div><div class="v">${session.durationSeconds != null ? fmtT(session.durationSeconds * 1000) : '—'}</div></div>
    <div class="chip"><div class="k">有效动作</div><div class="v">${effective}</div></div>
    <div class="chip ${usable ? 'ok' : 'bad'}"><div class="k">可用性</div><div class="v">${usable ? '可用' : '不可用'}</div></div>
    ${screenCount ? `<div class="chip"><div class="k">截图</div><div class="v">${shotsUsed.length}/${screenCount}</div></div>` : ''}
  </div>
</header>

${warnings.length ? `<div class="warn"><h2>⚠ 安全与可用性提示</h2><ul>${warnings.map((w) => `<li>${w}</li>`).join('')}</ul></div>` : ''}

${browserHtml ? `<h2 class="sec">浏览器流程（按导航分阶段）</h2>${browserHtml}` : ''}
${desktopHtml ? `<h2 class="sec">桌面流程（按活动窗口分段）</h2>${desktopHtml}` : ''}
${!browserHtml && !desktopHtml ? '<div class="stage"><div class="empty">未找到可渲染的事件证据。检查 session.json —— 录制可能已被丢弃或从未正常启动。</div></div>' : ''}

<div class="legend">
  <span><i class="dot" style="background:#0f7b53"></i>首选选择器（testId / role）— 生成回放代码优先用</span>
  <span><i class="dot" style="background:#8b94a6"></i>次选（id / name / text）</span>
  <span><i class="dot" style="background:#b3261e"></i>css — 最后手段，页面改版即失效</span>
</div>

<footer>
  由 record-replay-suite / recording-storyboard 生成于 ${new Date().toLocaleString('zh-CN')}。<br>
  单文件离线故事板，截图已 base64 内嵌，无外部依赖。<br>
  <strong>本文件继承原录制的敏感性</strong>——自动遮蔽为启发式，分享前请人工复核，尤其是内嵌截图。
</footer>
</div>
<script>
document.querySelectorAll('.shot img').forEach(function(img){
  img.addEventListener('click', function(){ img.classList.toggle('zoom'); });
});
document.addEventListener('keydown', function(e){
  if (e.key === 'Escape') document.querySelectorAll('.shot img.zoom').forEach(function(i){ i.classList.remove('zoom'); });
});
</script>
</body>
</html>`;

fs.writeFileSync(outPath, html);
const size = fs.statSync(outPath).size;
const hm = size > 1048576 ? `${(size / 1048576).toFixed(1)}MB` : `${Math.round(size / 1024)}KB`;

console.log(JSON.stringify({
  ok: true, output: outPath, sizeBytes: size, size: hm,
  mode, usable, effectiveActions: effective,
  browserStages: visibleStages.length, desktopSegments: visibleDesk.length,
  screenshotsEmbedded: shotsUsed.length, screenshotsTotal: screenCount,
  secretsMasked: maskedCount,
  traceChunks: traceChunks.length,
  warnings: warnings.length,
}, null, 2));
