'use strict';
const $ = id => document.getElementById(id);
const col = $('col'), logEl = $('log'), input = $('input');
let cfg = {}, busy = false, curText = '', curEl = null, lastUserMsg = '', currentSession = '';
const toolCards = new Map();
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const scroll = () => { logEl.scrollTop = logEl.scrollHeight; };
const shortModel = m => { const t = String(m || ''); return t.includes('/') ? t.split('/').pop() : t; };
const activeProfile = () => (cfg.profiles || []).find(p => p.id === cfg.activeProfileId) || (cfg.profiles || [])[0] || null;
/* Per-session model: cfg.sessionModels[path] = {profileId, model, thinkingLevel}.
   Top-level activeProfileId/model/thinkingLevel = last used, the default
   for brand-new sessions. Changing model/thinking records into the
   current session only; switching sessions restores that session's pick. */
const sessionSelection = p => (cfg.sessionModels && p && cfg.sessionModels[p]) || null;
const currentSelection = () => ({ profileId: cfg.activeProfileId, model: cfg.model, thinkingLevel: cfg.thinkingLevel || 'medium' });
async function rememberSessionModel() {
  if (!currentSession || !cfg.activeProfileId || !cfg.model) return;
  cfg.sessionModels = cfg.sessionModels || {};
  const sel = currentSelection();
  if (JSON.stringify(cfg.sessionModels[currentSession]) === JSON.stringify(sel)) return;
  delete cfg.sessionModels[currentSession];
  cfg.sessionModels[currentSession] = sel;
  await window.fingo.saveCfg({ sessionModels: cfg.sessionModels }, false);
}

/* ---------- mini markdown + highlight (escape first, no raw HTML) ---------- */
function highlight(code) {
  let s = esc(code);
  s = s.replace(/(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)/g, '\u0001$1\u0002');
  s = s.replace(/(&quot;[^&]*?&quot;|'[^'\n]*'|`[^`]*`)/g, '\u0003$1\u0004');
  s = s.replace(/\b(const|let|var|function|return|if|else|for|while|class|import|from|export|new|await|async|def|print|True|False|None|public|static|void|int|fn|mut|impl|struct)\b/g, '<span class="tok-k">$1</span>');
  s = s.replace(/\b(\d+(?:\.\d+)?)\b/g, '<span class="tok-n">$1</span>');
  s = s.replace(/\u0001([\s\S]*?)\u0002/g, '<span class="tok-c">$1</span>').replace(/\u0003([\s\S]*?)\u0004/g, '<span class="tok-s">$1</span>');
  return s;
}
function inline(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\*([^*\n]+)\*/g, '<i>$1</i>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
}
function md(text) {
  const parts = String(text).split(/```(\w*)\n?([\s\S]*?)(?:```|$)/g);
  let html = '';
  for (let i = 0; i < parts.length; i += 3) {
    const seg = parts[i] || '';
    const lines = seg.split('\n'); let list = null;
    const closeList = () => { if (list) { html += '</' + list + '>'; list = null; } };
    for (const line of lines) {
      const h = line.match(/^(#{1,3})\s+(.*)/), ul = line.match(/^\s*[-*]\s+(.*)/), ol = line.match(/^\s*\d+\.\s+(.*)/), q = line.match(/^>\s?(.*)/);
      if (h) { closeList(); html += `<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`; }
      else if (ul) { if (list !== 'ul') { closeList(); html += '<ul>'; list = 'ul'; } html += `<li>${inline(ul[1])}</li>`; }
      else if (ol) { if (list !== 'ol') { closeList(); html += '<ol>'; list = 'ol'; } html += `<li>${inline(ol[1])}</li>`; }
      else if (q) { closeList(); html += `<blockquote>${inline(q[1])}</blockquote>`; }
      else if (line.trim()) { closeList(); html += `<p>${inline(line)}</p>`; }
      else closeList();
    }
    closeList();
    if (i + 2 < parts.length && parts[i + 2] !== undefined && parts[i + 1] !== undefined) {
      html += `<pre><button class="copy" data-copy="${esc(parts[i + 2])}">复制</button><code>${highlight(parts[i + 2].replace(/\n$/, ''))}</code></pre>`;
    }
  }
  return html;
}

/* ---------- diff ---------- */
function diffHtml(oldText, newText) {
  const a = String(oldText || '').split('\n'), b = String(newText || '').split('\n');
  const m = a.length, n = b.length, dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  let i = 0, j = 0, out = '';
  while (i < m && j < n) {
    if (a[i] === b[j]) { out += `<span class="diff-ctx">  ${esc(a[i])}</span>\n`; i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out += `<span class="diff-del">- ${esc(a[i])}</span>\n`; i++; }
    else { out += `<span class="diff-add">+ ${esc(b[j])}</span>\n`; j++; }
  }
  while (i < m) out += `<span class="diff-del">- ${esc(a[i++])}</span>\n`;
  while (j < n) out += `<span class="diff-add">+ ${esc(b[j++])}</span>\n`;
  return out;
}

/* ---------- message rendering ---------- */
function hideHero() { const h = $('hero'); if (h) h.remove(); }
function addSys(text, cls) { const d = document.createElement('div'); d.className = 'msg ' + (cls || 'sys'); d.textContent = text; col.appendChild(d); scroll(); return d; }
function addUser(text, atts) {
  hideHero();
  const d = document.createElement('div'); d.className = 'msg me';
  const t = document.createElement('div'); t.textContent = text; d.appendChild(t);
  if (atts && atts.length) {
    const row = document.createElement('div'); row.className = 'msg-attach';
    for (const a of atts) {
      if (a.kind === 'image' && a.dataUrl) { const img = document.createElement('img'); img.src = a.dataUrl; img.alt = a.name; img.title = a.name; row.appendChild(img); }
      else row.appendChild(attachChip(a, false));
    }
    d.appendChild(row);
  }
  col.appendChild(d); scroll();
}
function addMsgActions(d, text) {
  d.querySelector('.msg-actions')?.remove();
  const row = document.createElement('div'); row.className = 'msg-actions';
  const btn = document.createElement('button'); btn.className = 'copy'; btn.textContent = '复制';
  btn.onclick = () => { window.fingo.copy(text); btn.textContent = '已复制'; setTimeout(() => btn.textContent = '复制', 1200); };
  const regen = document.createElement('button'); regen.className = 'regen-btn'; regen.textContent = '重新生成'; regen.title = '重新生成上一条';
  regen.onclick = () => { if (!busy && lastUserMsg) { input.value = lastUserMsg; send(); } };
  row.append(btn, regen); d.appendChild(row);
  markLatestRegen();
}
function markLatestRegen() {
  const all = [...col.querySelectorAll('.msg.assistant .regen-btn')];
  all.forEach((b, i) => { b.style.display = i === all.length - 1 ? '' : 'none'; });
}
function addAssistant(text) {
  hideHero();
  const d = document.createElement('div'); d.className = 'msg assistant';
  d.innerHTML = '<div class="who">FINGO</div><div class="md"></div>';
  d.querySelector('.md').innerHTML = md(text);
  col.appendChild(d); addMsgActions(d, text); scroll(); return d;
}
function toolLabel(name, args) {
  const a = args || {};
  if (name === 'bash') return '运行命令 · ' + String(a.command || '').slice(0, 80);
  if (name === 'read') return '读取 · ' + (a.path || '');
  if (name === 'write') return '写入 · ' + (a.path || '');
  if (name === 'edit') return '修改 · ' + (a.path || '');
  return name + ' · ' + JSON.stringify(a).slice(0, 80);
}
function addToolCard(id, name, args) {
  hideHero();
  const d = document.createElement('details'); d.className = 'tool';
  let body = '';
  if (name === 'edit' && args && (args.oldText !== undefined)) body = `<pre>${diffHtml(args.oldText, args.newText)}</pre>`;
  else if (name === 'write' && args && args.content !== undefined) body = `<pre>${diffHtml('', String(args.content).slice(0, 4000))}</pre>`;
  else if (name === 'bash' && args) body = `<pre>$ ${esc(args.command || '')}</pre>`;
  d.innerHTML = `<summary><span class="dot"></span><span class="lbl">${esc(toolLabel(name, args))}</span></summary><div class="body">${body}<pre class="out" style="display:none"></pre></div>`;
  d.dataset.toolName = name || '';
  d.dataset.toolPath = (args && (args.path || args.file_path)) || '';
  col.appendChild(d); toolCards.set(id, d); scroll(); return d;
}
function finishToolCard(id, result, isError) {
  const d = toolCards.get(id); if (!d) return;
  d.classList.add(isError ? 'fail' : 'done');
  const text = result && result.content ? result.content.filter(c => c.type === 'text').map(c => c.text).join('\n') : '';
  if (text.trim()) { const out = d.querySelector('.out'); out.style.display = 'block'; out.textContent = text.slice(0, 6000); }
  // Files the model just wrote/edited show up inline, right under the tool
  // card, with preview/open/save-as — no trip to the file manager.
  if (!isError && ['write', 'edit'].includes(d.dataset.toolName) && d.dataset.toolPath && !d.dataset.outputShown) {
    d.dataset.outputShown = '1';
    addOutputCard({ path: d.dataset.toolPath }, d);
  }
  scroll();
}

/* ---------- attachments ---------- */
let attachments = [];
const fmtSize = n => { n = Number(n) || 0; if (n < 1024) return n + ' B'; if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'; return (n / 1048576).toFixed(1) + ' MB'; };
const extLabel = name => { const e = String(name || '').split('.').pop(); return (e && e.length <= 5 ? e : 'FILE').toUpperCase(); };
function attachChip(a, removable) {
  const chip = document.createElement('div'); chip.className = 'attach-chip'; chip.title = a.path || a.name;
  if (a.kind === 'image' && a.dataUrl) { const img = document.createElement('img'); img.src = a.dataUrl; img.alt = a.name; chip.appendChild(img); }
  else { const ico = document.createElement('span'); ico.className = 'attach-ico'; ico.textContent = extLabel(a.name); chip.appendChild(ico); }
  const meta = document.createElement('div'); meta.className = 'attach-meta';
  meta.innerHTML = '<div class="attach-name"></div><div class="attach-size"></div>';
  meta.querySelector('.attach-name').textContent = a.name;
  meta.querySelector('.attach-size').textContent = fmtSize(a.size) + (a.kind === 'image' ? ' · 图片' : a.kind === 'text' ? ' · 文本' : ' · 文件');
  chip.appendChild(meta);
  if (removable) {
    const x = document.createElement('button'); x.className = 'attach-x'; x.textContent = '✕'; x.title = '移除附件';
    x.onclick = () => { attachments = attachments.filter(t => t !== a); renderAttachments(); };
    chip.appendChild(x);
  }
  return chip;
}
function renderAttachments() {
  const row = $('attachRow'); row.innerHTML = '';
  row.classList.toggle('show', attachments.length > 0);
  for (const a of attachments) row.appendChild(attachChip(a, true));
}
function addAttachment(a) {
  if (!a || !a.name) return;
  if (attachments.length >= 20) { addSys('一次最多 20 个附件', 'err'); return; }
  attachments.push(a); renderAttachments();
}
async function addFiles(fileList) {
  const files = [...(fileList || [])];
  const paths = [], blobs = [];
  for (const f of files) {
    const p = window.fingo.pathForFile ? window.fingo.pathForFile(f) : '';
    if (p) paths.push(p); else blobs.push(f);
  }
  if (paths.length) {
    const list = await window.fingo.readAttachments(paths);
    (list || []).forEach(addAttachment);
    if (!list || list.length < paths.length) addSys('有文件没读进来（可能是文件夹）', 'err');
  }
  for (const f of blobs) {
    const buf = await f.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = ''; for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode(...bytes.subarray(i, i + 32768));
    const data = btoa(bin);
    if (f.type && f.type.startsWith('image/')) {
      addAttachment({ name: f.name || '粘贴的图片.png', size: f.size, mime: f.type, kind: 'image', data, dataUrl: 'data:' + f.type + ';base64,' + data });
    } else if (f.size <= 512 * 1024) {
      addAttachment({ name: f.name || '附件', size: f.size, mime: f.type || 'text/plain', kind: 'text', text: await f.text() });
    } else addSys('「' + (f.name || '附件') + '」太大且没有本地路径，存到项目文件夹再拖进来', 'err');
  }
  input.focus();
}

/* ---------- output files inline ---------- */
const shownOutputs = new Set();
function addOutputCard(file, afterEl) {
  if (!file || !file.path) return null;
  const key = file.path + '|' + (file.mtime || '');
  const card = document.createElement('div'); card.className = 'output-card'; card.dataset.path = file.path;
  const name = file.name || String(file.path).split(/[\\/]/).pop();
  card.innerHTML = '<div class="output-head"><span class="output-ico"></span><div class="output-meta"><div class="output-name"></div><div class="output-sub"></div></div>' +
    '<div class="output-actions"><button data-act="preview">预览</button><button data-act="open">打开</button><button data-act="show">所在文件夹</button><button data-act="save">另存为</button></div></div>' +
    '<div class="output-preview"></div>';
  card.querySelector('.output-ico').textContent = extLabel(name);
  card.querySelector('.output-name').textContent = name;
  card.querySelector('.output-sub').textContent = [file.size != null ? fmtSize(file.size) : '', file.path].filter(Boolean).join(' · ');
  const preview = card.querySelector('.output-preview');
  let loaded = false;
  card.querySelector('[data-act=preview]').onclick = async e => {
    const btn = e.currentTarget;
    if (preview.classList.contains('show')) { preview.classList.remove('show'); btn.textContent = '预览'; return; }
    if (!loaded) {
      btn.textContent = '加载中…';
      const r = await window.fingo.previewFile(file.path);
      loaded = true;
      if (!r || !r.ok) preview.innerHTML = '<pre>' + esc((r && r.error) || '预览失败') + '</pre>';
      else if (r.kind === 'image') { const img = document.createElement('img'); img.src = r.dataUrl; img.alt = r.name; preview.appendChild(img); }
      else if (r.kind === 'pdf') { const o = document.createElement('object'); o.type = 'application/pdf'; o.data = r.dataUrl; preview.appendChild(o); }
      else if (r.kind === 'html') { const fr = document.createElement('iframe'); fr.setAttribute('sandbox', ''); fr.srcdoc = r.text; preview.appendChild(fr); }
      else if (r.kind === 'text') { const pre = document.createElement('pre'); pre.textContent = r.text; preview.appendChild(pre); }
      else preview.innerHTML = '<pre>这个格式不能内嵌预览，点「打开」用系统软件看。</pre>';
      if (r && r.ok) card.querySelector('.output-sub').textContent = fmtSize(r.size) + ' · ' + r.path;
    }
    preview.classList.add('show'); btn.textContent = '收起';
    scroll();
  };
  card.querySelector('[data-act=open]').onclick = async () => { const r = await window.fingo.openFile(file.path); if (r && !r.ok) addSys('打开失败：' + (r.error || ''), 'err'); };
  card.querySelector('[data-act=show]').onclick = () => window.fingo.showFile(file.path);
  card.querySelector('[data-act=save]').onclick = async () => { const r = await window.fingo.saveFileAs(file.path); if (r && r.ok) addSys('已保存到 ' + r.path); };
  if (afterEl && afterEl.parentNode === col) afterEl.after(card); else col.appendChild(card);
  shownOutputs.add(key);
  scroll();
  return card;
}
let turnStartedAt = 0;
async function showRecentOutputs() {
  if (!turnStartedAt) return;
  const since = turnStartedAt; turnStartedAt = 0;
  try {
    const files = await window.fingo.recentFiles(since - 500);
    for (const f of (files || []).reverse()) {
      if (shownOutputs.has(f.path + '|' + f.mtime)) continue;
      if ([...col.querySelectorAll('.output-card')].some(c => c.dataset.path === f.path)) continue;
      addOutputCard(f);
    }
  } catch {}
}

/* ---------- status ---------- */
function setBusy(b) {
  busy = b;
  $('stateDot').className = 'dot' + (b ? ' busy' : '');
  $('stateText').textContent = b ? '工作中…' : '就绪';
  const send = $('send'); send.classList.toggle('stop', b); send.title = b ? '停止 Esc' : '发送 Enter';
  send.innerHTML = b
    ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>'
    : '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';
}
async function refreshStats() {
  const r = await window.fingo.command({ type: 'get_session_stats' });
  if (r && r.success && r.data) {
    const t = r.data.tokens || {};
    $('stTokens').textContent = (t.total || 0).toLocaleString() + ' tokens（入 ' + (t.input || 0).toLocaleString() + ' / 出 ' + (t.output || 0).toLocaleString() + '）';
    const cu = r.data.contextUsage;
    $('stCtx').textContent = cu && cu.percent != null ? '上下文 ' + Math.round(cu.percent) + '%' : '';
  }
  const s = await window.fingo.command({ type: 'get_state' });
  if (s && s.success && s.data && 'sessionFile' in s.data) { currentSession = s.data.sessionFile || ''; markActiveSession(); }
}
const PERM_MODES = [
  { id: 'readonly', label: '仅查看', desc: '仅读取文件与分析，不修改代码' },
  { id: 'workspace', label: '工作区内修改', desc: '允许编辑工作区文件' },
  { id: 'full', label: '完全权限', desc: '自动执行，无需反复确认' },
];
const permMode = () => PERM_MODES.find(m => m.id === cfg.permissionMode) || PERM_MODES[1];

/* ---------- theme ---------- */
const THEME_PRESETS = [
  { name: '暖黑黄铜', accent: '#cda45e', bg: '#171412' },
  { name: '纯黑银', accent: '#d8d8dc', bg: '#0a0a0b' },
  { name: '墨绿', accent: '#8fbf9f', bg: '#101613' },
  { name: '深海蓝', accent: '#7aa7d9', bg: '#0e141d' },
  { name: '酒红', accent: '#d98a7a', bg: '#1a1113' },
  { name: '米白', accent: '#a8742c', bg: '#f2ede3' },
];
function shade(hex, f) { // f<1 darker, >1 lighter
  const n = parseInt(hex.slice(1), 16);
  const c = [n >> 16, (n >> 8) & 255, n & 255].map(v => Math.max(0, Math.min(255, Math.round(f < 1 ? v * f : v + (255 - v) * (f - 1)))));
  return '#' + c.map(v => v.toString(16).padStart(2, '0')).join('');
}
function luminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  const c = [n >> 16, (n >> 8) & 255, n & 255].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function applyTheme(t) {
  const root = document.documentElement.style;
  if (!t) { root.cssText = ''; return; }
  // Pick text by real contrast against the background, not hex magnitude,
  // so mid-tone custom backgrounds never get near-invisible titles.
  const light = luminance(t.bg) > 0.18;
  root.setProperty('--bg', t.bg);
  root.setProperty('--accent', t.accent);
  root.setProperty('--rail', shade(t.bg, light ? 0.94 : 0.78));
  root.setProperty('--side', shade(t.bg, light ? 0.97 : 0.87));
  root.setProperty('--panel', shade(t.bg, light ? 0.94 : 1.18));
  root.setProperty('--panel2', shade(t.bg, light ? 0.9 : 1.38));
  root.setProperty('--composer', shade(t.bg, light ? 0.97 : 1.26));
  root.setProperty('--text', light ? '#221d16' : '#f4f0e8');
  root.setProperty('--muted', light ? '#574d3d' : '#b3a99b');
  root.setProperty('--faint', light ? '#776c58' : '#8a8072');
  root.setProperty('--on-accent', luminance(t.accent) > 0.35 ? '#221806' : '#fff8ec');
  root.setProperty('--line', light ? 'rgba(34,29,22,.12)' : 'rgba(244,240,232,.08)');
}
async function setTheme(t) {
  cfg.theme = t; applyTheme(t); markPreset();
  await window.fingo.saveCfg({ theme: t }, false);
}
function markPreset() {
  const cur = cfg.theme || THEME_PRESETS[0];
  document.querySelectorAll('.preset').forEach((el, i) => el.classList.toggle('sel', THEME_PRESETS[i].accent === cur.accent && THEME_PRESETS[i].bg === cur.bg));
}
function openTheme() {
  const row = $('presetRow'); row.innerHTML = '';
  THEME_PRESETS.forEach(p => {
    const d = document.createElement('div');
    d.className = 'preset'; d.title = p.name;
    d.style.background = 'linear-gradient(135deg,' + p.bg + ' 55%,' + p.accent + ' 55%)';
    d.innerHTML = '<span>' + p.name + '</span>';
    d.onclick = () => setTheme({ accent: p.accent, bg: p.bg });
    row.appendChild(d);
  });
  markPreset();
  $('themeDlg').showModal();
}
const THINK_LEVELS = [
  { value: 'low', label: '思考 低' },
  { value: 'medium', label: '思考 中' }, { value: 'high', label: '思考 高' },
];
function renderPicker(el, items, value, title, onPick) {
  const cur = items.find(i => i.value === value) || items[0];
  el.innerHTML = '';
  const btn = document.createElement('button');
  btn.className = 'picker-btn'; btn.title = title; btn.setAttribute('aria-haspopup', 'listbox');
  btn.innerHTML = '<span class="picker-label"></span><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="m6 9 6 6 6-6"/></svg>';
  btn.querySelector('.picker-label').textContent = cur ? cur.label : '';
  const menu = document.createElement('div'); menu.className = 'picker-menu'; menu.setAttribute('role', 'listbox');
  for (const item of items) {
    const b = document.createElement('button');
    b.className = 'picker-item' + (item.value === value ? ' sel' : '');
    b.innerHTML = '<span class="tick">' + (item.value === value ? '✓' : '') + '</span><span class="name"></span>';
    b.querySelector('.name').textContent = item.label;
    b.onclick = e => { e.stopPropagation(); el.classList.remove('open'); if (item.value !== value) onPick(item.value); };
    menu.appendChild(b);
  }
  btn.onclick = e => {
    e.stopPropagation();
    document.querySelectorAll('.picker.open').forEach(x => { if (x !== el) x.classList.remove('open'); });
    el.classList.toggle('open');
  };
  el.append(btn, menu);
}
document.addEventListener('click', () => document.querySelectorAll('.picker.open').forEach(x => x.classList.remove('open')));
document.addEventListener('keydown', e => { if (e.key === 'Escape') document.querySelectorAll('.picker.open').forEach(x => x.classList.remove('open')); });

/* ---------- model selector: grouped by API profile ---------- */
function prettyModel(m) {
  const t = shortModel(m).replace(/[-_]+/g, ' ').trim();
  if (!t) return '未命名模型';
  const brand = { deepseek: 'DeepSeek', qwen: 'Qwen', glm: 'GLM', gpt: 'GPT', kimi: 'Kimi', minimax: 'MiniMax', fingo: 'Fingo', llama: 'Llama', claude: 'Claude', gemini: 'Gemini' };
  return t.split(' ').map(w => {
    const m = w.match(/^([a-z]+)(.*)$/i);
    if (m && brand[m[1].toLowerCase()]) return brand[m[1].toLowerCase()] + m[2];
    return /^[a-z]+$/i.test(w) && w.length > 2 ? w[0].toUpperCase() + w.slice(1) : (/^[a-z]{1,2}$/i.test(w) ? w.toUpperCase() : w);
  }).join(' ').replace(/\b(\d+(?:\.\d+)?)b\b/gi, '$1B').replace(/\bq(\d) k m\b/i, 'Q$1_K_M');
}
function profileHost(p) {
  try { return new URL(p.baseUrl).host; } catch { return String(p.baseUrl || '').replace(/^https?:\/\//, '').split('/')[0]; }
}
function profileModels(p) {
  const list = Array.isArray(p.models) && p.models.length ? p.models : (p.model ? [{ id: p.model, name: p.model }] : []);
  return list.filter(m => m && m.id);
}
function renderModelPicker(el) {
  const profiles = (cfg.profiles || []).filter(p => profileModels(p).length);
  const active = profiles.find(p => p.id === cfg.activeProfileId) || profiles[0] || null;
  const activeModel = active ? (profileModels(active).find(m => m.id === cfg.model) || profileModels(active).find(m => m.id === active.model) || profileModels(active)[0]) : null;
  el.innerHTML = '';
  const btn = document.createElement('button');
  btn.className = 'picker-btn'; btn.title = '切换模型'; btn.setAttribute('aria-haspopup', 'listbox'); btn.setAttribute('aria-expanded', 'false');
  btn.innerHTML = '<span class="picker-label"></span><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="m6 9 6 6 6-6"/></svg>';
  btn.querySelector('.picker-label').textContent = activeModel ? (activeModel.name && activeModel.name !== activeModel.id ? activeModel.name : prettyModel(activeModel.id)) : '未添加接口';
  const menu = document.createElement('div');
  menu.className = 'picker-menu model-menu'; menu.setAttribute('role', 'listbox'); menu.setAttribute('aria-label', '选择模型');
  menu.innerHTML =
    '<div class="model-search"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8"/></svg>' +
    '<input placeholder="搜索模型" aria-label="搜索模型"></div><div class="model-list"></div>' +
    '<div class="model-foot"><button type="button"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>添加或管理接口' +
    '<svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m9 6 6 6-6 6"/></svg></button></div>';
  const search = menu.querySelector('input'), list = menu.querySelector('.model-list');
  let kbIdx = -1;
  const visibleRows = () => [...list.querySelectorAll('.model-row')];
  function paintKb() { visibleRows().forEach((r, i) => r.classList.toggle('kb', i === kbIdx)); visibleRows()[kbIdx]?.scrollIntoView({ block: 'nearest' }); }
  function draw() {
    const q = search.value.trim().toLowerCase();
    list.innerHTML = ''; kbIdx = -1;
    let shown = 0;
    for (const p of profiles) {
      const models = profileModels(p).filter(m => {
        if (!q) return true;
        return [p.name, m.id, m.name, prettyModel(m.id), profileHost(p)].join(' ').toLowerCase().includes(q);
      });
      if (!models.length) continue;
      const g = document.createElement('div'); g.className = 'model-group';
      g.innerHTML = '<span class="gname"></span><span class="gline"></span>';
      g.querySelector('.gname').textContent = p.name || '未命名接口';
      list.appendChild(g);
      for (const m of models) {
        shown++;
        const sel = active && p.id === active.id && activeModel && m.id === activeModel.id;
        const label = m.name && m.name !== m.id ? m.name : prettyModel(m.id);
        const row = document.createElement('button');
        row.type = 'button'; row.className = 'model-row' + (sel ? ' sel' : '');
        row.setAttribute('role', 'option'); row.setAttribute('aria-selected', String(!!sel));
        row.innerHTML = '<span class="model-meta"><span class="model-name"><span class="mn"></span>' +
          (sel ? '<span class="badge">使用中</span>' : '') +
          '</span><span class="model-desc"></span></span><span class="model-check">' +
          (sel ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m4.5 12.5 5 5 10-11"/></svg>' : '') + '</span>';
        row.querySelector('.mn').textContent = label;
        row.querySelector('.model-desc').textContent = [m.id, profileHost(p)].filter(Boolean).join(' · ');
        row.title = (p.name || '') + ' · ' + m.id;
        row.onclick = e => { e.stopPropagation(); close(); if (!sel) switchProfile(p.id, m.id); };
        list.appendChild(row);
      }
    }
    if (!shown) list.innerHTML = '<div class="model-empty">' + (profiles.length ? '没有匹配的模型' : '还没添加模型接口') + '<br>在设置里添加一组接口后，这里就能切换。</div>';
  }
  function close() { el.classList.remove('open'); btn.setAttribute('aria-expanded', 'false'); }
  search.addEventListener('click', e => e.stopPropagation());
  search.addEventListener('input', draw);
  search.addEventListener('keydown', e => {
    const rows = visibleRows();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); if (!rows.length) return;
      kbIdx = e.key === 'ArrowDown' ? Math.min(rows.length - 1, kbIdx + 1) : Math.max(0, kbIdx - 1); paintKb();
    } else if (e.key === 'Enter') { e.preventDefault(); (rows[kbIdx] || rows[0])?.click(); }
    else if (e.key === 'Escape') { close(); btn.focus(); }
  });
  menu.querySelector('.model-foot button').onclick = e => { e.stopPropagation(); close(); openSettings(); };
  menu.addEventListener('click', e => e.stopPropagation());
  btn.onclick = e => {
    e.stopPropagation();
    const willOpen = !el.classList.contains('open');
    document.querySelectorAll('.picker.open').forEach(x => x.classList.remove('open'));
    if (willOpen) { search.value = ''; draw(); el.classList.add('open'); btn.setAttribute('aria-expanded', 'true'); setTimeout(() => search.focus(), 30); }
    else btn.setAttribute('aria-expanded', 'false');
  };
  draw();
  el.append(btn, menu);
}
function applyCfgToUi() {
  const projName = cfg.cwd ? cfg.cwd.split(/[\\/]/).pop() : '';
  $('folderName').textContent = projName || '选择项目';
  $('folderBtn').title = cfg.cwd || '选择项目文件夹';
  $('sideProjectName').textContent = projName || '没有项目';
  $('sideProject').title = cfg.cwd || '选择项目文件夹';
  $('setupHint').classList.toggle('show', !cfg.baseUrl);
  $('stCwd').textContent = cfg.cwd || '未选项目';
  $('stModel').textContent = shortModel(cfg.model);
  $('permLabel').textContent = permMode().label; renderPermPop(); applyTheme(cfg.theme);
  $('side').classList.toggle('hidden', cfg.sidebar === false);
  renderModelPicker($('modelPick'));
  renderPicker($('thinkPick'), THINK_LEVELS, cfg.thinkingLevel || 'medium', '思考强度', async v => {
    cfg.thinkingLevel = v;
    applyCfgToUi(); // re-render picker so label/checkmark move immediately
    await window.fingo.saveCfg({ thinkingLevel: v }, false);
    await rememberSessionModel();
    await window.fingo.command({ type: 'set_thinking_level', level: v });
  });
}

/* ---------- sessions & file tree ---------- */
async function refreshSessions() {
  const list = await window.fingo.listSessions();
  const box = $('sessions'); box.innerHTML = '';
  if (!list.length) { box.innerHTML = '<div class="empty-note">无聊天</div>'; return; }
  for (const s of list) {
    const d = document.createElement('div'); d.className = 'sess' + (s.path === currentSession ? ' active' : ''); d.dataset.path = s.path;
    d.title = s.cwd || '';
    const sel = sessionSelection(s.path);
    const selProfile = sel && (cfg.profiles || []).find(p => p.id === sel.profileId);
    const selModel = sel && selProfile && profileModels(selProfile).find(m => m.id === sel.model);
    const modelLabel = sel ? (selModel && selModel.name && selModel.name !== selModel.id ? selModel.name : prettyModel(sel.model)) : '';
    d.innerHTML = `<span class="t">${esc(s.title)}</span>` + (modelLabel ? `<span class="sess-model" title="${esc((selProfile ? selProfile.name + ' · ' : '') + sel.model)}">${esc(modelLabel)}</span>` : '') + `<button class="x" title="删除会话">✕</button>`;
    d.onclick = () => switchSession(s.path);
    d.querySelector('.x').onclick = async e => {
      e.stopPropagation();
      const wasCurrent = s.path === currentSession;
      if (busy && wasCurrent) { addSys('正在生成，先停止再删除当前对话', 'err'); return; }
      const r = await window.fingo.deleteSession(s.path);
      if (!r || r.ok === false) { addSys((r && r.error) || '删除会话失败', 'err'); refreshSessions(); return; }
      if (cfg.sessionModels) delete cfg.sessionModels[s.path];
      if (wasCurrent || r.wasCurrent) {
        // Deleted the live session: main already moved Pi to a new one.
        // Clear the view; never reload messages from the deleted file.
        currentSession = ''; col.innerHTML = ''; toolCards.clear(); showHero();
        await refreshStats(); await rememberSessionModel();
      }
      refreshSessions();
    };
    box.appendChild(d);
  }
}
function markActiveSession() {
  document.querySelectorAll('.sess').forEach(el => el.classList.toggle('active', el.dataset.path === currentSession));
}
function renderMessages(messages) {
  col.innerHTML = ''; toolCards.clear();
  let any = false;
  for (const m of messages || []) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content || []);
    if (m.role === 'user') {
      const t = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n');
      const imgs = blocks.filter(b => b.type === 'image' && b.data).map(b => ({ name: '图片', kind: 'image', size: Math.round(b.data.length * 0.75), dataUrl: 'data:' + (b.mimeType || 'image/png') + ';base64,' + b.data }));
      if (t || imgs.length) { addUser(t, imgs); lastUserMsg = t; any = true; }
    }
    else if (m.role === 'assistant') {
      for (const b of blocks) {
        if (b.type === 'text' && b.text.trim()) { addAssistant(b.text); any = true; }
        if (b.type === 'toolCall') { const card = addToolCard(b.id, b.name, b.arguments); card.classList.add('done'); any = true; }
      }
    } else if (m.role === 'toolResult') { finishToolCard(m.toolCallId, m, m.isError); }
  }
  if (!any) showHero();
  scroll();
}
async function loadCurrentMessages() {
  const r = await window.fingo.command({ type: 'get_messages' });
  renderMessages(r && r.success && r.data ? r.data.messages : []);
}
// Restore session p's own profile+model+thinking. Cross-profile needs a
// kernel restart with that profile's endpoint; lastSession is pointed at
// p first so the restarted Pi resumes exactly this session. Same-profile
// model/thinking changes go through RPC without a restart.
async function applySessionSelection(p) {
  const sel = sessionSelection(p);
  if (!sel) { await rememberSessionModel(); return; } // legacy session: adopt last used
  const target = (cfg.profiles || []).find(x => x.id === sel.profileId);
  if (!target) { await rememberSessionModel(); return; } // profile deleted: adopt last used
  if (sel.profileId !== cfg.activeProfileId) {
    target.model = sel.model;
    if (!profileModels(target).some(m => m.id === sel.model)) target.models = [{ id: sel.model, name: sel.model }, ...profileModels(target)];
    cfg.activeProfileId = target.id;
    cfg.baseUrl = target.baseUrl; cfg.apiKey = target.apiKey; cfg.model = sel.model;
    cfg.thinkingLevel = sel.thinkingLevel || cfg.thinkingLevel;
    applyCfgToUi();
    await window.fingo.saveCfg({ profiles: cfg.profiles, activeProfileId: target.id, thinkingLevel: cfg.thinkingLevel, lastSession: p, sessionModels: cfg.sessionModels }, true);
    cfg = await window.fingo.getCfg(); applyCfgToUi();
  } else if (sel.model !== cfg.model) {
    const ap = activeProfile();
    if (ap) { ap.model = sel.model; if (!profileModels(ap).some(m => m.id === sel.model)) ap.models = [{ id: sel.model, name: sel.model }, ...profileModels(ap)]; }
    cfg.model = sel.model; cfg.thinkingLevel = sel.thinkingLevel || cfg.thinkingLevel;
    applyCfgToUi();
    await window.fingo.saveCfg({ model: sel.model, profiles: cfg.profiles, activeProfileId: cfg.activeProfileId, thinkingLevel: cfg.thinkingLevel, sessionModels: cfg.sessionModels }, false);
    const r = await window.fingo.command({ type: 'set_model', provider: 'fingo-custom', modelId: sel.model });
    if (!r || !r.success) { await window.fingo.saveCfg({ lastSession: p }, false); await window.fingo.start(); }
  } else if (sel.thinkingLevel && sel.thinkingLevel !== cfg.thinkingLevel) {
    cfg.thinkingLevel = sel.thinkingLevel; applyCfgToUi();
    await window.fingo.saveCfg({ thinkingLevel: cfg.thinkingLevel }, false);
  }
  if (cfg.thinkingLevel) await window.fingo.command({ type: 'set_thinking_level', level: cfg.thinkingLevel });
}
async function switchSession(p) {
  if (busy || p === currentSession) return;
  await rememberSessionModel(); // outgoing session keeps its own pick
  const sel = sessionSelection(p);
  if (sel && sel.profileId !== cfg.activeProfileId) {
    // Different endpoint: restart kernel on that profile, resuming p.
    currentSession = p;
    await applySessionSelection(p);
    await loadCurrentMessages(); await refreshStats(); refreshSessions();
    return;
  }
  const r = await window.fingo.command({ type: 'switch_session', sessionPath: p });
  if (r && r.success) {
    currentSession = (r.data && r.data.recoveredFromCorruptSession) ? '' : p;
    if (currentSession) await applySessionSelection(p);
    await loadCurrentMessages(); await refreshStats(); refreshSessions();
    if (r.data && r.data.note) addSys(r.data.note);
  }
  else addSys('切换会话失败：' + (r && r.error || ''), 'err');
}
async function newChat() {
  if (busy) return;
  await rememberSessionModel();
  const r = await window.fingo.command({ type: 'new_session' });
  if (r && r.success) {
    col.innerHTML = ''; toolCards.clear(); showHero();
    await refreshStats();
    await rememberSessionModel(); // new session starts on last used, then diverges freely
    refreshSessions(); input.focus();
  }
}
function renderTree(nodes, parent) {
  for (const n of nodes) {
    const d = document.createElement('div');
    d.className = 'node' + (n.dir ? ' dir' : '');
    d.textContent = (n.dir ? '▸ ' : '· ') + n.name;
    parent.appendChild(d);
    if (n.dir) {
      const kids = document.createElement('div'); kids.className = 'kids closed'; parent.appendChild(kids);
      renderTree(n.children || [], kids);
      d.onclick = () => { kids.classList.toggle('closed'); d.textContent = (kids.classList.contains('closed') ? '▸ ' : '▾ ') + n.name; };
    } else {
      d.title = '点击把路径放进输入框';
      d.onclick = () => { input.value += (input.value && !input.value.endsWith(' ') ? ' ' : '') + n.path + ' '; input.focus(); };
    }
  }
}
async function refreshTree() {
  const tree = await window.fingo.fileTree();
  const box = $('tree'); box.innerHTML = '';
  if (!tree.length) { box.innerHTML = '<div class="empty-note">选了项目文件夹，这里会显示文件。点文件把路径发给 Fingo。</div>'; return; }
  renderTree(tree, box);
}
function showHero() {
  if ($('hero')) return;
  const h = document.createElement('div'); h.id = 'hero';
  h.innerHTML = '<svg class="mark" viewBox="-5 -5 110 110" fill="currentColor" aria-hidden="true"><path d="M53 47C51 26 63 10 86 10C88 33 74 48 53 47Z" transform="rotate(0 50 50)"/><path d="M53 47C51 26 63 10 86 10C88 33 74 48 53 47Z" transform="rotate(120 50 50)"/><path d="M53 47C51 26 63 10 86 10C88 33 74 48 53 47Z" transform="rotate(240 50 50)"/></svg><h1>你要干嘛</h1>';
  const chips = document.createElement('div'); chips.className = 'chips';
  ['看看这个项目是做什么的', '找一下有没有明显的 bug', '帮我写个 README'].forEach(t => {
    const c = document.createElement('button'); c.className = 'chip'; c.textContent = t;
    c.onclick = () => { input.value = t; send(); };
    chips.appendChild(c);
  });
  h.appendChild(chips); col.prepend(h);
}

/* ---------- approval card (extension_ui_request) ---------- */
let pendingUi = null;
function showApproval(ev) {
  pendingUi = ev;
  $('apTitle').textContent = ev.title || '允许执行？';
  $('apDetail').textContent = ev.message || (ev.options ? ev.options.join('\n') : '');
  $('approval').classList.add('show'); scroll();
}
function answerApproval(yes) {
  if (!pendingUi) return;
  const ev = pendingUi; pendingUi = null;
  $('approval').classList.remove('show');
  if (ev.method === 'confirm') window.fingo.uiResponse({ id: ev.id, confirmed: yes });
  else if (ev.method === 'select') window.fingo.uiResponse(yes && ev.options && ev.options.length ? { id: ev.id, value: ev.options[0] } : { id: ev.id, cancelled: true });
  else window.fingo.uiResponse({ id: ev.id, cancelled: !yes, value: yes ? '' : undefined });
}
$('apYes').onclick = () => answerApproval(true);
$('apNo').onclick = () => answerApproval(false);

/* ---------- pi events ---------- */
window.fingo.onEvent(ev => {
  if (ev.type === 'extension_ui_request') {
    if (['confirm', 'select', 'input', 'editor'].includes(ev.method)) showApproval(ev);
    else if (ev.method === 'notify' && ev.message) addSys(ev.message);
    return;
  }
  if (ev.type === 'agent_start') { setBusy(true); if (!turnStartedAt) turnStartedAt = Date.now(); }
  else if (ev.type === 'message_update' && ev.assistantMessageEvent) {
    const a = ev.assistantMessageEvent;
    if (a.type === 'text_delta') {
      if (!curEl) { hideHero(); curText = ''; curEl = document.createElement('div'); curEl.className = 'msg assistant'; curEl.innerHTML = '<div class="who">FINGO</div><div class="md"></div>'; col.appendChild(curEl); }
      curText += a.delta;
      curEl.querySelector('.md').innerHTML = md(curText);
      scroll();
    }
  } else if (ev.type === 'message_end' && ev.message && ev.message.role === 'assistant') {
    const text = (ev.message.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    if (curEl && text) {
      curEl.querySelector('.md').innerHTML = md(text);
      addMsgActions(curEl, text);
    }
    curEl = null; curText = '';
    if (ev.message.errorMessage) addSys(ev.message.errorMessage, 'err');
  } else if (ev.type === 'tool_execution_start') addToolCard(ev.toolCallId, ev.toolName, ev.args);
  else if (ev.type === 'tool_execution_end') finishToolCard(ev.toolCallId, ev.result, ev.isError);
  else if (ev.type === 'agent_settled') { setBusy(false); curEl = null; showRecentOutputs(); refreshStats().then(() => rememberSessionModel()); refreshSessions(); refreshTree(); }
  else if (ev.type === 'stderr' && ev.text && ev.text.trim()) addSys(ev.text.trim().slice(0, 500), 'err');
  else if (ev.type === 'pi_exit') { setBusy(false); addSys('内核已退出 (' + ev.code + ')，下次发送自动重启'); }
  else if (ev.type === 'response' && ev.success === false && ev.command === 'prompt') addSys('发送失败：' + ev.error + '（先在设置里填接口）', 'err');
});

/* ---------- slash commands ---------- */
const SLASH = [
  { cmd: '/new', desc: '新对话', run: () => newChat() },
  { cmd: '/clear', desc: '清空当前显示', run: () => { col.innerHTML = ''; showHero(); } },
  { cmd: '/model', desc: '切换模型（/model 模型ID）', run: arg => arg ? setModel(arg) : openSettings() },
  { cmd: '/compact', desc: '压缩上下文省 token', run: async () => { addSys('正在压缩上下文…'); const r = await window.fingo.command({ type: 'compact' }); addSys(r && r.success ? '压缩完成' : '压缩失败：' + (r && r.error || '')); refreshStats(); } },
  { cmd: '/folder', desc: '选择项目文件夹', run: () => chooseFolder() },
  { cmd: '/settings', desc: '打开设置', run: () => openSettings() },
  { cmd: '/help', desc: '快捷键：Ctrl+N 新对话 · Ctrl+B 侧边栏 · Ctrl+, 设置 · Esc 停止', run: () => addSys('Ctrl+N 新对话 · Ctrl+B 侧边栏 · Ctrl+, 设置 · Esc 停止 · Enter 发送') },
];
let slashSel = 0, piCommands = [];
function slashItems() {
  const v = input.value;
  if (!v.startsWith('/') || v.includes(' ')) return [];
  const extra = piCommands.map(c => ({ cmd: '/' + c.name, desc: c.description || c.source || '', run: null }));
  return [...SLASH, ...extra].filter(s => s.cmd.startsWith(v)).slice(0, 8);
}
function renderSlash() {
  const items = slashItems(); const box = $('slash');
  if (!items.length) { box.classList.remove('show'); return; }
  slashSel = Math.min(slashSel, items.length - 1);
  box.innerHTML = items.map((s, i) => `<div class="item${i === slashSel ? ' sel' : ''}" data-i="${i}"><span class="cmd">${esc(s.cmd)}</span><span class="desc">${esc(s.desc)}</span></div>`).join('');
  box.classList.add('show');
  box.querySelectorAll('.item').forEach(el => el.onclick = () => pickSlash(items[Number(el.dataset.i)]));
}
function pickSlash(item) {
  $('slash').classList.remove('show');
  if (item.run && item.cmd !== '/model') { input.value = ''; item.run(''); }
  else { input.value = item.cmd + ' '; input.focus(); }
}
async function runSlash(text) {
  const [head, ...rest] = text.split(' ');
  const item = SLASH.find(s => s.cmd === head);
  if (item) { item.run(rest.join(' ').trim()); return true; }
  return false;
}

/* ---------- send / model / folder / settings ---------- */
async function send() {
  const msg = input.value.trim();
  const atts = attachments;
  if (!msg && !atts.length) return;
  input.value = ''; $('slash').classList.remove('show'); autoGrow();
  if (!atts.length && msg.startsWith('/') && await runSlash(msg)) return;
  attachments = []; renderAttachments();
  lastUserMsg = msg;
  addUser(msg || '（附件）', atts);
  let full = msg || '请看附件。';
  const images = [];
  for (const a of atts) {
    if (a.kind === 'image' && a.data) { images.push({ type: 'image', data: a.data, mimeType: a.mime || 'image/png' }); full += '\n\n[图片附件：' + a.name + ']'; }
    else if (a.kind === 'text') full += '\n\n--- 附件文件：' + a.name + (a.path ? '（' + a.path + '）' : '') + ' ---\n```\n' + String(a.text || '').slice(0, 120000) + '\n```';
    else full += '\n\n[附件文件：' + (a.path || a.name) + '，请用工具读取它]';
  }
  if (!turnStartedAt) turnStartedAt = Date.now();
  const cmd = { type: 'prompt', message: full };
  if (images.length) cmd.images = images;
  if (busy) cmd.streamingBehavior = 'steer';
  setBusy(true);
  const r = await window.fingo.command(cmd);
  if (r && r.success === false) { setBusy(false); addSys('发送失败：' + r.error + '（先在设置里填接口）', 'err'); }
}
async function setModel(m) {
  const ap = activeProfile();
  if (ap) {
    ap.model = m;
    ap.models = profileModels(ap);
    if (!ap.models.some(x => x.id === m)) ap.models.unshift({ id: m, name: m });
  }
  cfg.model = m;
  applyCfgToUi();
  await window.fingo.saveCfg({ model: m, profiles: cfg.profiles, activeProfileId: cfg.activeProfileId }, false);
  await rememberSessionModel();
  const r = await window.fingo.command({ type: 'set_model', provider: 'fingo-custom', modelId: m });
  if (!r || !r.success) { await window.fingo.start(); await loadCurrentMessages(); }
  addSys('模型已切换：' + shortModel(m));
  refreshSessions();
}
async function switchProfile(id, modelId) {
  const target = (cfg.profiles || []).find(p => p.id === id);
  if (!target) return;
  if (id === cfg.activeProfileId) { if (modelId && modelId !== cfg.model) await setModel(modelId); return; }
  if (modelId) target.model = modelId;
  cfg.activeProfileId = id;
  cfg.baseUrl = target.baseUrl; cfg.apiKey = target.apiKey; cfg.model = target.model;
  applyCfgToUi();
  await window.fingo.saveCfg({ profiles: cfg.profiles, activeProfileId: id, lastSession: currentSession || cfg.lastSession }, true);
  cfg = await window.fingo.getCfg(); applyCfgToUi();
  await rememberSessionModel();
  if (cfg.thinkingLevel) await window.fingo.command({ type: 'set_thinking_level', level: cfg.thinkingLevel });
  await loadCurrentMessages(); refreshStats(); refreshSessions();
  addSys('已切换：' + target.name + ' · ' + shortModel(target.model));
}
async function chooseFolder() {
  const p = await window.fingo.chooseFolder();
  if (p) {
    cfg = await window.fingo.getCfg(); applyCfgToUi();
    col.innerHTML = ''; showHero(); refreshTree(); refreshSessions(); refreshStats();
    addSys('项目：' + p);
  }
}
/* ---------- settings: API profiles + permission dropdown ---------- */
let draft = null; // { profiles, activeId, editingId, perm } — edits apply on 保存, 取消 discards
const draftProfile = () => draft.profiles.find(p => p.id === draft.editingId) || draft.profiles[0];
const PROVIDERS = [
  { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', hint: 'OpenAI 官方接口，填入 API Key 和模型 ID。' },
  { name: 'Anthropic', baseUrl: 'https://api.anthropic.com/v1', hint: 'Anthropic 的 OpenAI 兼容接口，填入 API Key 和模型 ID。' },
  { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', hint: 'DeepSeek 官方接口，填入 API Key 和模型 ID。' },
  { name: 'Qwen · 阿里百炼', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', hint: '阿里云百炼 OpenAI 兼容接口，填入 API Key 和模型 ID。' },
  { name: 'Kimi · Moonshot', baseUrl: 'https://api.moonshot.cn/v1', hint: '月之暗面 Kimi 官方接口，填入 API Key 和模型 ID。' },
  { name: 'GLM · 智谱', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', hint: '智谱 GLM 官方接口，填入 API Key 和模型 ID。' },
  { name: 'MiniMax', baseUrl: 'https://api.minimax.chat/v1', hint: 'MiniMax 官方接口，填入 API Key 和模型 ID。' },
  { name: '魔搭 ModelScope', baseUrl: 'https://api-inference.modelscope.cn/v1', hint: '魔搭 API-Inference，填入访问令牌和模型 ID。' },
  { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', hint: 'OpenRouter 聚合接口，填入 API Key 和模型 ID。' },
  { name: '硅基流动 SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', hint: '硅基流动接口，填入 API Key 和模型 ID。' },
  { name: '本地 · LM Studio / Bionic', baseUrl: 'http://127.0.0.1:1234/v1', hint: '本机模型服务，先在本机软件里开启本地服务器；API Key 可留空。' },
];
let formState = null; // { id|null, tab, provider }
function renderProfileList() {
  const box = $('profileList'); box.innerHTML = '';
  for (const p of draft.profiles) {
    const d = document.createElement('div');
    d.className = 'profile' + (formState && formState.id === p.id ? ' editing' : '');
    const ready = !!(p.baseUrl && profileModels(p).length);
    const meta = [profileModels(p).length + ' 个模型', p.model, profileHost(p)].filter(Boolean).join(' · ') || '尚未填写';
    d.innerHTML = '<span class="dot' + (ready ? ' on' : '') + '" title="' + (ready ? '已配置' : '未配置完整') + '"></span><div class="info"><div class="pname"><span class="nm"></span>' +
      '</div><div class="pmeta"></div></div>';
    d.querySelector('.nm').textContent = p.name || '未命名接口';
    d.querySelector('.pmeta').textContent = meta;
    const edit = document.createElement('button'); edit.className = 'edit'; edit.textContent = '编辑';
    edit.onclick = e => { e.stopPropagation(); openProfileForm(p); };
    d.appendChild(edit);
    if (draft.profiles.length > 1) {
      const del = document.createElement('button'); del.className = 'del'; del.textContent = '删除'; del.title = '删除这组接口（保存设置后生效）';
      del.onclick = e => {
        e.stopPropagation();
        draft.profiles = draft.profiles.filter(x => x.id !== p.id);
        if (draft.activeId === p.id) draft.activeId = draft.profiles[0].id;
        if (formState && formState.id === p.id) closeProfileForm();
        renderProfileList();
      };
      d.appendChild(del);
    }
    d.onclick = () => openProfileForm(p);
    box.appendChild(d);
  }
}
function renderProviderMenu() {
  const cur = PROVIDERS[formState.provider] || PROVIDERS[0];
  $('provCurName').textContent = cur.name;
  $('provCurHost').textContent = profileHost(cur);
  $('provHint').textContent = cur.hint + ' Base URL：' + cur.baseUrl;
  const menu = $('provMenu'); menu.innerHTML = '';
  PROVIDERS.forEach((prov, i) => {
    const b = document.createElement('button');
    b.className = 'perm-item' + (i === formState.provider ? ' sel' : '');
    b.setAttribute('role', 'option');
    b.innerHTML = '<span class="tick">' + (i === formState.provider ? '✓' : '') + '</span><span><b></b><span class="desc"></span></span>';
    b.querySelector('b').textContent = prov.name;
    b.querySelector('.desc').textContent = prov.baseUrl;
    b.onclick = () => { formState.provider = i; $('provWrap').classList.remove('open'); $('provBtn').setAttribute('aria-expanded', 'false'); renderProviderMenu(); };
    menu.appendChild(b);
  });
}
function setFormTab(tab) {
  formState.tab = tab;
  document.querySelectorAll('.form-tabs button').forEach(b => b.classList.toggle('sel', b.dataset.tab === tab));
  $('formProvider').hidden = tab !== 'provider';
  $('formCustom').hidden = tab !== 'custom';
}
function formBaseKey() {
  if (formState.tab === 'provider') return { name: PROVIDERS[formState.provider].name, baseUrl: PROVIDERS[formState.provider].baseUrl, apiKey: $('provKey').value.trim() };
  return { name: $('profName').value.trim(), baseUrl: $('baseUrl').value.trim(), apiKey: $('apiKey').value.trim() };
}
function renderCatalog() {
  const box = $('modelCatalog'); box.innerHTML = '';
  if (!formState.models.length) {
    box.innerHTML = '<div class="cat-empty">目录还是空的，获取可用模型或手动添加。</div>';
    return;
  }
  formState.models.forEach((m, i) => {
    const row = document.createElement('div');
    row.className = 'cat-row'; row.draggable = true; row.dataset.i = i;
    row.innerHTML = '<span class="grip" title="拖动排序">⠿</span>' +
      '<button type="button" class="sel-dot' + (m.id === formState.selected ? ' on' : '') + '" title="设为默认模型"></button>' +
      '<input class="cat-id" placeholder="模型 ID"><input class="cat-name" placeholder="显示名">' +
      '<button type="button" class="cat-del" title="删除">✕</button>';
    const idIn = row.querySelector('.cat-id'), nameIn = row.querySelector('.cat-name');
    idIn.value = m.id; nameIn.value = m.name === m.id ? '' : (m.name || '');
    nameIn.placeholder = m.id ? prettyModel(m.id) : '显示名';
    idIn.oninput = () => { const old = m.id; m.id = idIn.value.trim(); if (formState.selected === old) formState.selected = m.id; };
    nameIn.oninput = () => { m.name = nameIn.value.trim() || m.id; };
    row.querySelector('.sel-dot').onclick = () => { if (m.id) { formState.selected = m.id; renderCatalog(); } };
    row.querySelector('.cat-del').onclick = () => {
      formState.models.splice(i, 1);
      if (formState.selected === m.id) formState.selected = formState.models[0] ? formState.models[0].id : '';
      renderCatalog();
    };
    row.addEventListener('dragstart', e => { row.classList.add('dragging'); e.dataTransfer.setData('text/plain', String(i)); });
    row.addEventListener('dragend', () => row.classList.remove('dragging'));
    row.addEventListener('dragover', e => e.preventDefault());
    row.addEventListener('drop', e => {
      e.preventDefault();
      const from = Number(e.dataTransfer.getData('text/plain'));
      if (Number.isNaN(from) || from === i) return;
      const [moved] = formState.models.splice(from, 1);
      formState.models.splice(i, 0, moved);
      renderCatalog();
    });
    box.appendChild(row);
  });
}
async function fetchCatalog() {
  const { baseUrl, apiKey } = formBaseKey();
  if (!baseUrl) { $('catalogHint').textContent = '先填 Base URL 再获取。'; return; }
  const btn = $('fetchModels');
  btn.disabled = true; btn.textContent = '获取中…';
  $('catalogHint').textContent = '正在向 ' + baseUrl + '/models 拉取…';
  try {
    const r = await window.fingo.fetchModels(baseUrl, apiKey);
    if (!r || !r.ok) { $('catalogHint').textContent = (r && r.error) || '获取失败，可以手动添加模型'; return; }
    // Union, never replace: fetched + already-saved/manual models all stay,
    // then persist immediately (DSH-style) so the session picker shows
    // every model without a second save step.
    const seen = new Set(); const merged = [];
    for (const m of [...formState.models, ...r.models]) {
      const id = String(m && m.id || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id); merged.push({ id, name: String(m.name || '').trim() || id });
    }
    formState.models = merged;
    if (!formState.models.some(m => m.id === formState.selected)) formState.selected = formState.models[0].id;
    renderCatalog();
    const wasActive = !formState.id || formState.id === cfg.activeProfileId;
    const ok = await persistProfileForm({ keepOpen: true, apply: wasActive });
    $('catalogHint').textContent = '已保存 ' + formState.models.length + ' 个模型，会话里点模型名就能任意切换。';
    if (!ok) $('catalogHint').textContent = '拉到 ' + formState.models.length + ' 个模型，点「保存接口」保存。';
  } finally { btn.disabled = false; btn.textContent = '获取可用模型'; }
}
function openProfileForm(p) {
  const provIdx = p ? PROVIDERS.findIndex(x => x.baseUrl === p.baseUrl) : 2;
  formState = {
    id: p ? p.id : null,
    tab: p && provIdx < 0 ? 'custom' : 'provider',
    provider: provIdx >= 0 ? provIdx : 2,
    models: p ? JSON.parse(JSON.stringify(profileModels(p))) : [],
    selected: p ? (p.model || '') : '',
  };
  $('provKey').value = p ? (p.apiKey || '') : '';
  $('profName').value = p ? (p.name || '') : '';
  $('baseUrl').value = p ? (p.baseUrl || '') : '';
  $('apiKey').value = p ? (p.apiKey || '') : '';
  $('catalogHint').textContent = '一个接口可以挂很多模型。点「获取可用模型」自动拉取，或手动添加；点圆点选模型，保存接口后立即应用到当前会话；拖动排序。';
  $('profileForm').hidden = false;
  setFormTab(formState.tab); renderProviderMenu(); renderCatalog(); renderProfileList();
  $('profileForm').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  setTimeout(() => (formState.tab === 'provider' ? $('provKey') : $('profName')).focus(), 60);
}
function closeProfileForm() { formState = null; $('profileForm').hidden = true; $('provWrap').classList.remove('open'); if (draft) renderProfileList(); }
// Persist the form's profile to config right away (no second 保存设置
// step). With apply, it also becomes the current session's profile+model
// immediately: picker label, kernel and session record all move together.
async function persistProfileForm({ keepOpen = false, apply = true } = {}) {
  if (!formState) return true;
  const base = formBaseKey();
  const seen = new Set(); const models = [];
  for (const m of formState.models) {
    const id = String(m.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id); models.push({ id, name: String(m.name || '').trim() || id });
  }
  if (!base.baseUrl || !models.length) { if (!keepOpen) addSys('接口还没填完整：Base URL 和至少一个模型必填', 'err'); return false; }
  const data = { ...base, models, model: models.some(m => m.id === formState.selected) ? formState.selected : models[0].id };
  let saved;
  if (formState.id) { saved = draft.profiles.find(p => p.id === formState.id); Object.assign(saved, data); }
  else {
    saved = { id: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), ...data };
    draft.profiles.push(saved); formState.id = saved.id;
  }
  if (apply) draft.activeId = saved.id;
  const profiles = draft.profiles.map(p => ({ ...p, models: profileModels(p) }));
  const ap = profiles.find(p => p.id === (apply ? saved.id : cfg.activeProfileId)) || profiles[0];
  const restart = apply && (ap.baseUrl !== cfg.baseUrl || ap.apiKey !== cfg.apiKey || ap.model !== cfg.model ||
    JSON.stringify(profileModels(ap)) !== JSON.stringify(profileModels(activeProfile() || {})));
  const next = { profiles, activeProfileId: ap.id, permissionMode: draft.perm };
  if (currentSession) next.lastSession = currentSession;
  await window.fingo.saveCfg(next, restart);
  cfg = await window.fingo.getCfg();
  draft.profiles = JSON.parse(JSON.stringify(cfg.profiles || []));
  draft.activeId = cfg.activeProfileId;
  applyCfgToUi(); // session picker label/checkmark update immediately
  if (apply) await rememberSessionModel();
  if (restart) { await loadCurrentMessages(); refreshStats(); }
  refreshSessions();
  if (!keepOpen) closeProfileForm();
  renderProfileList();
  return true;
}
async function saveProfileForm() { return persistProfileForm({ apply: true }); }
function renderPermMenu() {
  const cur = PERM_MODES.find(m => m.id === draft.perm) || PERM_MODES[1];
  $('permCurLabel').textContent = cur.label;
  $('permCurDesc').textContent = '— ' + cur.desc;
  const menu = $('permMenu'); menu.innerHTML = '';
  for (const m of PERM_MODES) {
    const b = document.createElement('button');
    b.className = 'perm-item' + (m.id === draft.perm ? ' sel' : '');
    b.setAttribute('role', 'option');
    b.innerHTML = '<span class="tick">' + (m.id === draft.perm ? '✓' : '') + '</span><span><b></b><span class="desc"></span></span>';
    b.querySelector('b').textContent = m.label;
    b.querySelector('.desc').textContent = m.desc;
    b.onclick = () => { draft.perm = m.id; $('permWrap').classList.remove('open'); $('permBtn').setAttribute('aria-expanded', 'false'); renderPermMenu(); };
    menu.appendChild(b);
  }
}
async function openSettings() {
  cfg = await window.fingo.getCfg();
  draft = {
    profiles: JSON.parse(JSON.stringify(cfg.profiles || [])),
    activeId: cfg.activeProfileId,
    editingId: cfg.activeProfileId,
    perm: cfg.permissionMode || 'workspace',
  };
  if (!draft.profiles.length) draft.profiles = [{ id: 'p' + Date.now().toString(36), name: '自定义接口', baseUrl: '', apiKey: '', model: '' }];
  if (!draft.profiles.some(p => p.id === draft.activeId)) draft.activeId = draft.profiles[0].id;
  $('permWrap').classList.remove('open');
  formState = null; $('profileForm').hidden = true;
  document.querySelectorAll('.set-nav button').forEach(b => b.classList.toggle('sel', b.dataset.pane === 'models'));
  $('pane-models').hidden = false; $('pane-perm').hidden = true;
  renderProfileList(); renderPermMenu();
  $('dlg').showModal();
}
document.querySelectorAll('.set-nav button').forEach(b => b.onclick = () => {
  document.querySelectorAll('.set-nav button').forEach(x => x.classList.toggle('sel', x === b));
  $('pane-models').hidden = b.dataset.pane !== 'models';
  $('pane-perm').hidden = b.dataset.pane !== 'perm';
});
document.querySelectorAll('.form-tabs button').forEach(b => b.onclick = () => setFormTab(b.dataset.tab));
$('addProfile').onclick = () => openProfileForm(null);
$('formCancel').onclick = closeProfileForm;
$('formSave').onclick = saveProfileForm;
$('fetchModels').onclick = fetchCatalog;
$('addModelRow').onclick = () => { formState.models.push({ id: '', name: '' }); renderCatalog(); const rows = document.querySelectorAll('#modelCatalog .cat-id'); rows[rows.length - 1]?.focus(); };
$('provBtn').onclick = e => {
  e.stopPropagation();
  const open = $('provWrap').classList.toggle('open');
  $('provBtn').setAttribute('aria-expanded', String(open));
};
document.addEventListener('click', e => { if (!e.target.closest('#provWrap')) { $('provWrap').classList.remove('open'); $('provBtn').setAttribute('aria-expanded', 'false'); } });
$('permBtn').onclick = e => {
  e.stopPropagation();
  const open = $('permWrap').classList.toggle('open');
  $('permBtn').setAttribute('aria-expanded', String(open));
};
document.addEventListener('click', e => { if (!e.target.closest('#permWrap')) { $('permWrap').classList.remove('open'); $('permBtn').setAttribute('aria-expanded', 'false'); } });
$('send').onclick = () => busy ? window.fingo.command({ type: 'abort' }) : send();
$('folderBtn').onclick = chooseFolder;
function renderPermPop() {
  const menu = $('permPopMenu'); menu.innerHTML = '';
  for (const m of PERM_MODES) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'perm-pop-item' + (m.id === permMode().id ? ' sel' : '');
    b.setAttribute('role', 'option'); b.setAttribute('aria-selected', String(m.id === permMode().id));
    b.innerHTML = '<span class="pm"><b></b><span class="desc"></span></span>' +
      '<span class="tick"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m4.5 12.5 5 5 10-11"/></svg></span>';
    b.querySelector('b').textContent = m.label;
    b.querySelector('.desc').textContent = m.desc;
    b.onclick = async e => {
      e.stopPropagation();
      $('permPick').classList.remove('open'); $('permPill').setAttribute('aria-expanded', 'false');
      if (m.id === cfg.permissionMode) return;
      cfg.permissionMode = m.id;
      applyCfgToUi();
      await window.fingo.saveCfg({ permissionMode: cfg.permissionMode, lastSession: currentSession || cfg.lastSession }, true);
      await loadCurrentMessages(); refreshStats();
      addSys('权限：' + permMode().label + '（' + permMode().desc + '）');
    };
    menu.appendChild(b);
  }
}
$('permPill').onclick = e => {
  e.stopPropagation();
  const willOpen = !$('permPick').classList.contains('open');
  document.querySelectorAll('.picker.open').forEach(x => x.classList.remove('open'));
  if (willOpen) { renderPermPop(); $('permPick').classList.add('open'); }
  $('permPill').setAttribute('aria-expanded', String(willOpen));
};
$('permPopMenu').addEventListener('click', e => e.stopPropagation());
$('newChat').onclick = newChat;
$('railHome').onclick = newChat;
$('sideProject').onclick = chooseFolder;
$('plusBtn').onclick = async () => {
  const list = await window.fingo.chooseAttachments();
  (list || []).forEach(addAttachment);
  input.focus();
};
/* drag & drop + paste attachments */
(function () {
  const box = $('composerBox');
  let dragDepth = 0;
  document.addEventListener('dragenter', e => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { dragDepth++; box.classList.add('drag'); } });
  document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; box.classList.remove('drag'); } });
  document.addEventListener('dragover', e => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) e.preventDefault(); });
  document.addEventListener('drop', e => {
    if (!e.dataTransfer || !e.dataTransfer.files.length) return;
    e.preventDefault(); dragDepth = 0; box.classList.remove('drag');
    addFiles(e.dataTransfer.files);
  });
  input.addEventListener('paste', e => {
    const files = e.clipboardData ? [...e.clipboardData.files] : [];
    if (files.length) { e.preventDefault(); addFiles(files); }
  });
})();
/* top folder button: open current session workspace + file panel */
async function openWorkspaceFolder() {
  if (!cfg.cwd) { await chooseFolder(); if (!cfg.cwd) return; }
  const fp = $('filePanel');
  fp.classList.add('show'); $('toggleFiles').classList.add('active'); refreshTree();
  const r = await window.fingo.openWorkspace();
  if (r && !r.ok) addSys('打开文件夹失败：' + (r.error || r.path || ''), 'err');
}
$('openWorkspace').onclick = openWorkspaceFolder;
$('openWorkspace2').onclick = openWorkspaceFolder;
$('setupHintBtn').onclick = openSettings;
$('railPlugins').onclick = () => $('openPlugins').click();
$('railTheme').onclick = openTheme;
$('themeDone').onclick = () => $('themeDlg').close();
$('themeReset').onclick = () => setTheme(null);
$('toggleFiles').onclick = () => { const fp = $('filePanel'); fp.classList.toggle('show'); $('toggleFiles').classList.toggle('active', fp.classList.contains('show')); if (fp.classList.contains('show')) refreshTree(); };
$('appMenu').onclick = e => { e.stopPropagation(); $('appDrop').classList.toggle('show'); };
document.addEventListener('click', e => { if (!e.target.closest('#appDrop')) $('appDrop').classList.remove('show'); });
$('dropNew').onclick = () => { $('appDrop').classList.remove('show'); newChat(); };
$('dropPlugins').onclick = () => { $('appDrop').classList.remove('show'); $('openPlugins').click(); };
$('dropSettings').onclick = () => { $('appDrop').classList.remove('show'); openSettings(); };
$('searchToggle').onclick = () => { const inp = $('sessSearch'); inp.classList.toggle('show'); if (inp.classList.contains('show')) inp.focus(); else { inp.value = ''; filterSessions(''); } };
function filterSessions(q) {
  document.querySelectorAll('.sess').forEach(el => { el.style.display = el.textContent.toLowerCase().includes(q.toLowerCase()) ? '' : 'none'; });
}
$('sessSearch').addEventListener('input', e => filterSessions(e.target.value));
$('refreshTree').onclick = refreshTree;
$('openSettings').onclick = openSettings;
$('cancelCfg').onclick = () => $('dlg').close();
$('saveCfg').onclick = async () => {
  if (formState && !(await saveProfileForm())) return;
  const profiles = draft.profiles.map((p, i) => ({
    id: p.id,
    name: String(p.name || '').trim() || ('接口 ' + (i + 1)),
    baseUrl: String(p.baseUrl || '').trim(),
    apiKey: String(p.apiKey || '').trim(),
    model: String(p.model || '').trim(),
    models: profileModels(p),
  }));
  const ap = profiles.find(p => p.id === draft.activeId) || profiles[0];
  const next = { profiles, activeProfileId: ap.id, baseUrl: ap.baseUrl, apiKey: ap.apiKey, model: ap.model, permissionMode: draft.perm };
  const restart = next.baseUrl !== cfg.baseUrl || next.apiKey !== cfg.apiKey || next.model !== cfg.model || next.permissionMode !== cfg.permissionMode || JSON.stringify(ap.models) !== JSON.stringify(profileModels(activeProfile() || {}));
  if (currentSession) next.lastSession = currentSession;
  await window.fingo.saveCfg(next, restart);
  cfg = await window.fingo.getCfg(); applyCfgToUi(); $('dlg').close();
  await rememberSessionModel(); // settings pick applies to the open session
  if (restart) await loadCurrentMessages();
  refreshSessions();
  addSys('设置已保存' + (restart ? '，内核已重启' : ''));
  refreshStats();
};
$('toggleSide').onclick = async () => {
  cfg.sidebar = cfg.sidebar === false;
  applyCfgToUi();
  await window.fingo.saveCfg({ sidebar: cfg.sidebar }, false);
};
function autoGrow() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 160) + 'px'; }
input.addEventListener('input', () => { autoGrow(); slashSel = 0; renderSlash(); });
input.addEventListener('keydown', e => {
  const items = slashItems();
  if (items.length && $('slash').classList.contains('show')) {
    if (e.key === 'ArrowDown') { e.preventDefault(); slashSel = (slashSel + 1) % items.length; renderSlash(); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); slashSel = (slashSel - 1 + items.length) % items.length; renderSlash(); return; }
    if (e.key === 'Tab' || (e.key === 'Enter' && input.value !== items[slashSel].cmd)) { e.preventDefault(); pickSlash(items[slashSel]); return; }
  }
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
});
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') { e.preventDefault(); newChat(); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') { e.preventDefault(); $('toggleSide').click(); }
  else if ((e.ctrlKey || e.metaKey) && e.key === ',') { e.preventDefault(); openSettings(); }
  else if (e.key === 'Escape' && busy) window.fingo.command({ type: 'abort' });
});
col.addEventListener('click', e => {
  const btn = e.target.closest('[data-copy]');
  if (btn) { window.fingo.copy(btn.dataset.copy); btn.textContent = '已复制'; setTimeout(() => btn.textContent = '复制', 1200); }
});

/* ---------- plugins manager ---------- */
let plugTab = 'extension', plugData = { items: [], packages: [] };
async function refreshPlugins() {
  plugData = await window.fingo.listPlugins();
  const all = plugTab === 'package' ? plugData.packages : plugData.items.filter(i => i.kind === plugTab);
  const box = $('plugList'); box.innerHTML = '';
  if (!all.length) {
    box.innerHTML = '<div class="empty-note">' + (plugTab === 'skill' ? '还没有技能。本地文件夹选一个带 SKILL.md 的目录，或装一个 Pi 包。' : plugTab === 'package' ? '还没有 Pi 包。上面填 npm:包名 安装。' : '还没有扩展。') + '</div>';
    return;
  }
  for (const item of all) {
    const d = document.createElement('div'); d.className = 'plug';
    const desc = item.desc || item.path || '';
    d.innerHTML = `<div class="info"><div class="name">${esc(item.name)} <span class="scope">${item.scope === 'project' ? '项目' : '全局'}${item.builtin ? ' · 内置' : ''}</span></div><div class="desc">${esc(desc)}</div></div>`;
    const view = document.createElement('button'); view.textContent = '查看';
    view.onclick = async () => {
      const r = await window.fingo.viewPlugin(item);
      $('viewTitle').textContent = item.name;
      $('viewBody').innerHTML = r.ok ? (r.md ? md(r.text) : '<pre>' + highlight(r.text) + '</pre>') : esc(r.error);
      $('viewDlg').showModal();
    };
    const tog = document.createElement('button');
    tog.textContent = item.enabled ? '已启用' : '已停用'; tog.className = item.enabled ? 'on' : '';
    tog.disabled = Boolean(item.builtin);
    tog.onclick = async () => {
      const r = await window.fingo.togglePlugin(item);
      $('plugOut').textContent = r.ok ? '已' + (item.enabled ? '停用' : '启用') + '，内核已重启' : r.error;
      refreshPlugins(); loadCurrentMessages();
    };
    const del = document.createElement('button'); del.textContent = '删除'; del.className = 'del'; del.disabled = Boolean(item.builtin);
    del.onclick = async () => {
      const r = await window.fingo.deletePlugin(item);
      $('plugOut').textContent = r.ok ? '已删除，内核已重启' : r.error;
      refreshPlugins(); loadCurrentMessages();
    };
    d.append(view, tog, del); box.appendChild(d);
  }
}
document.querySelectorAll('.tab').forEach(t => t.onclick = () => {
  plugTab = t.dataset.tab;
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('sel', x === t));
  refreshPlugins();
});
$('openPlugins').onclick = () => { $('plugOut').textContent = ''; refreshPlugins(); $('plugDlg').showModal(); };
$('plugClose').onclick = () => $('plugDlg').close();
$('viewClose').onclick = () => $('viewDlg').close();
$('plugInstall').onclick = async () => {
  const s = $('plugSource').value.trim(); if (!s) return;
  $('plugOut').textContent = '安装中…（要联网，可能等一会）';
  const r = await window.fingo.installSource(s);
  $('plugOut').textContent = (r.ok ? '安装成功，内核已重启\n' : '安装失败\n') + (r.output || '');
  refreshPlugins(); loadCurrentMessages();
};
$('plugLocal').onclick = async () => {
  const r = await window.fingo.installLocal();
  if (!r) return;
  $('plugOut').textContent = (r.ok ? '安装成功，内核已重启\n' : '安装失败\n') + (r.output || '');
  refreshPlugins(); loadCurrentMessages();
};

/* ---------- boot ---------- */
(async () => {
  cfg = await window.fingo.getCfg();
  // Resume with the last session's own model, not another session's.
  const bootSel = sessionSelection(cfg.lastSession);
  if (bootSel) {
    const target = (cfg.profiles || []).find(p => p.id === bootSel.profileId);
    if (target && (bootSel.profileId !== cfg.activeProfileId || bootSel.model !== cfg.model || bootSel.thinkingLevel !== cfg.thinkingLevel)) {
      target.model = bootSel.model;
      cfg.activeProfileId = target.id; cfg.baseUrl = target.baseUrl; cfg.apiKey = target.apiKey;
      cfg.model = bootSel.model; cfg.thinkingLevel = bootSel.thinkingLevel || cfg.thinkingLevel;
      await window.fingo.saveCfg({ profiles: cfg.profiles, activeProfileId: target.id, thinkingLevel: cfg.thinkingLevel, sessionModels: cfg.sessionModels }, false);
      cfg = await window.fingo.getCfg();
    }
  }
  applyCfgToUi();
  await window.fingo.start();
  if (cfg.thinkingLevel) window.fingo.command({ type: 'set_thinking_level', level: cfg.thinkingLevel });
  await loadCurrentMessages();
  await refreshStats(); await rememberSessionModel();
  applyCfgToUi(); // setup hint under composer shows when no API configured
  refreshSessions(); refreshTree(); refreshStats();
  const cmds = await window.fingo.command({ type: 'get_commands' });
  if (cmds && cmds.success && cmds.data) piCommands = cmds.data.commands || [];
  input.focus();
})();

/* ---------- custom titlebar window controls ---------- */
(function () {
  const setMax = m => { document.body.classList.toggle('maximized', !!m); $('winMax').title = m ? '还原' : '最大化'; };
  $('winMin').onclick = () => window.fingo.winMinimize();
  $('winMax').onclick = async () => setMax(await window.fingo.winToggleMaximize());
  $('winClose').onclick = () => window.fingo.winClose();
  window.fingo.onWindowState(d => setMax(d && d.maximized));
  window.fingo.winIsMaximized().then(setMax).catch(() => {});
  // Double-click empty titlebar area toggles maximize, like a native title bar.
  $('titlebar').addEventListener('dblclick', e => { if (!e.target.closest('button')) $('winMax').click(); });
})();
