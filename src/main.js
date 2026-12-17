const { app, BrowserWindow, ipcMain, dialog, clipboard, shell } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { createCfProxy } = require('./cf-proxy');
const { isValidSessionFile, quarantineSessionFile, isPathInDir, samePath, planSessionDelete } = require('./sessions');
const { normalizeProfiles, parseModelCatalog, supplementCatalog } = require('./profiles');
const { normalizeSessionModels, withoutSessionModel } = require('./session-models');

let win, pi = null, buf = '', seq = 0;
const deletedSessions = new Set(); // paths deleted this run: never resume/re-save them
const forgetDeleted = p => { for (const d of [...deletedSessions]) if (samePath(d, p)) deletedSessions.delete(d); };
const pending = new Map();
const cfgPath = () => path.join(app.getPath('userData'), 'config.json');
const agentDir = () => path.join(app.getPath('userData'), 'pi-agent');
const sessionsDir = () => path.join(app.getPath('userData'), 'sessions');
const DEFAULTS = { baseUrl: '', apiKey: '', model: '', profiles: null, activeProfileId: '', sessionModels: {}, cwd: '', permissionMode: 'workspace', theme: null, thinkingLevel: 'medium', lastSession: '', sidebar: true };
const loadCfg = () => { try { const c = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(cfgPath(), 'utf8')) }; if (c.permissionMode === 'auto') c.permissionMode = 'full'; if (c.permissionMode === 'ask') c.permissionMode = 'workspace'; if (!['readonly', 'workspace', 'full'].includes(c.permissionMode)) c.permissionMode = 'workspace'; if (c.thinkingLevel === 'off') c.thinkingLevel = 'low'; if (!['low', 'medium', 'high'].includes(c.thinkingLevel)) c.thinkingLevel = 'medium'; const n = normalizeProfiles(c); n.sessionModels = normalizeSessionModels(n.sessionModels, n.profiles); return n; } catch { return normalizeProfiles({ ...DEFAULTS }); } };
const saveCfg = c => { fs.mkdirSync(path.dirname(cfgPath()), { recursive: true }); fs.writeFileSync(cfgPath(), JSON.stringify(c, null, 2)); };

// Permission gate extension: in "ask" mode, bash/write/edit wait for a UI confirm
// (Pi forwards it as extension_ui_request; we answer extension_ui_response).
const PERMISSION_EXT = [
  '// Permission modes: readonly = read/analyze only, write/edit/bash blocked;',
  '// workspace = edits inside the project folder run freely, edits outside it',
  '// and bash commands ask first; full = never ask.',
  'import path from "node:path";',
  'export default function (pi) {',
  '  pi.on("tool_call", async (event, ctx) => {',
  '    const mode = process.env.FINGO_PERMISSION || "workspace";',
  '    if (mode === "full") return;',
  '    if (!["bash", "write", "edit"].includes(event.toolName)) return;',
  '    if (mode === "readonly") return { block: true, reason: "当前是「仅查看」权限，只能读取文件与分析，不能修改代码或运行命令" };',
  '    const input = event.input || {};',
  '    let outside = false;',
  '    if (mode === "workspace" && event.toolName !== "bash") {',
  '      let root = path.resolve(process.env.FINGO_WORKSPACE || process.cwd());',
  '      let target = path.resolve(root, String(input.path || input.file_path || ""));',
  '      if (process.platform === "win32") { root = root.toLowerCase(); target = target.toLowerCase(); }',
  '      const rel = path.relative(root, target);',
  '      outside = rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel);',
  '      if (!outside) return;',
  '    }',
  '    let detail = event.toolName === "bash" ? String(input.command || "") : String(input.path || input.file_path || "");',
  '    if (input.oldText) detail += "\\n- " + String(input.oldText).slice(0, 300) + "\\n+ " + String(input.newText || "").slice(0, 300);',
  '    const label = { bash: "运行命令", write: "写入文件", edit: "修改文件" }[event.toolName] + (outside ? "（项目文件夹外）" : "");',
  '    const ok = await ctx.ui.confirm(label, detail.slice(0, 800));',
  '    if (!ok) return { block: true, reason: "用户在 Fingo Code 中拒绝了这次操作" };',
  '  });',
  '}',
  '',
].join('\n');

// Cloudflare requests go through a local proxy that rewrites array content
// to string content for models that reject arrays (qwen2.5-coder; see
// cf-proxy.js). Other models pass through untouched.
let cfProxy = null, cfProxyPort = 0, cfTarget = '';
async function ensureCfProxy(baseUrl) {
  cfTarget = baseUrl.replace(/\/$/, '');
  if (!cfProxy) {
    cfProxy = createCfProxy(() => cfTarget);
    cfProxyPort = await cfProxy.listen();
  }
  return cfProxyPort;
}

function writePiConfig(c, proxyPort) {
  fs.mkdirSync(path.join(agentDir(), 'extensions'), { recursive: true });
  fs.mkdirSync(sessionsDir(), { recursive: true });
  let settings = {}; try { settings = JSON.parse(fs.readFileSync(path.join(agentDir(), 'settings.json'), 'utf8')); } catch {}
  settings.enableAnalytics = false;
  fs.writeFileSync(path.join(agentDir(), 'settings.json'), JSON.stringify(settings, null, 2));
  fs.writeFileSync(path.join(agentDir(), 'extensions', 'fingo-permission.js'), PERMISSION_EXT);
  if (c.baseUrl && c.model) {
    const active = (c.profiles || []).find(p => p.id === c.activeProfileId);
    const ids = [...new Set([...(active && Array.isArray(active.models) ? active.models.map(m => m.id) : []), c.model].filter(Boolean))];
    // reasoning:true is required or Pi defaults it to false and clamps every
    // thinking level to "off" (getSupportedThinkingLevels), so the UI picker
    // appeared stuck. Map all UI levels explicitly.
    const provider = { baseUrl: c.baseUrl, api: 'openai-completions', apiKey: c.apiKey || 'none', models: ids.map(id => ({ id, reasoning: true, input: ['text', 'image'], thinkingLevelMap: { off: 'none', low: 'low', medium: 'medium', high: 'high' } })) };
    // Cloudflare Workers AI (api.cloudflare.com): Pi's URL auto-detection already
    // drops `store` and keeps system role, but it does NOT set
    // requiresNonNullAssistantContent — without it, tool-call-only assistant
    // messages replay with content:null, which Workers AI rejects. Mirror the
    // compat Pi's built-in cloudflare-workers-ai catalog ships for these models
    // (verified against Pi 1.10.0 bundle + mock capture, 2026-12-16). Note:
    // max_completion_tokens and stream_options.include_usage are left as Pi
    // sends them; the built-in catalog does not override either for Workers AI.
    let host = ''; try { host = new URL(c.baseUrl).hostname; } catch {}
    if (host === 'api.cloudflare.com') {
      provider.compat = { supportsStore: false, supportsStrictMode: true, supportsLongCacheRetention: false, sendSessionAffinityHeaders: true, requiresNonNullAssistantContent: true };
      if (proxyPort) provider.baseUrl = 'http://127.0.0.1:' + proxyPort + '/v1';
    }
    fs.writeFileSync(path.join(agentDir(), 'models.json'), JSON.stringify({ providers: { 'fingo-custom': provider } }, null, 2));
  }
}
function send(obj) { if (win && !win.isDestroyed()) win.webContents.send('pi-event', obj); }
async function startPi() {
  stopPi();
  const c = loadCfg();
  let proxyPort = 0;
  let host = ''; try { host = new URL(c.baseUrl).hostname; } catch {}
  if (host === 'api.cloudflare.com') {
    try { proxyPort = await ensureCfProxy(c.baseUrl); } catch { proxyPort = 0; /* fall back to direct */ }
  }
  writePiConfig(c, proxyPort);
  const cli = path.join(__dirname, '..', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js').replace('app.asar', 'app.asar.unpacked');
  const args = [cli, '--mode', 'rpc', '--offline', '--agent-dir', agentDir(), '--session-dir', sessionsDir()];
  if (c.lastSession) {
    // A deleted/torn/corrupt last session must never be handed to Pi
    // (--session on it errors); drop it and start fresh instead.
    if (!deletedSessions.has(c.lastSession) && isValidSessionFile(c.lastSession)) args.push('--session', c.lastSession);
    else { const cfg = loadCfg(); cfg.lastSession = ''; saveCfg(cfg); }
  }
  if (c.baseUrl && c.model) args.push('--provider', 'fingo-custom', '--model', c.model);
  // Pi needs Node >=22.19 (enableCompileCache). Always use Electron's bundled Node
  // via process.execPath + ELECTRON_RUN_AS_NODE, never the user's system node.
  // Requires Electron >=39 (bundles Node 22.22); Electron 33 bundled Node 20.18 and crashed.
  pi = spawn(process.execPath, args, {
    cwd: c.cwd && fs.existsSync(c.cwd) ? c.cwd : app.getPath('home'),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PI_OFFLINE: '1', FINGO_PERMISSION: c.permissionMode, FINGO_WORKSPACE: c.cwd && fs.existsSync(c.cwd) ? c.cwd : app.getPath('home') },
    windowsHide: true,
  });
  buf = '';
  pi.stdout.setEncoding('utf8');
  pi.stdout.on('data', d => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let rec; try { rec = JSON.parse(line); } catch { send({ type: 'stderr', text: line }); continue; }
      if (rec.type === 'response' && rec.id && pending.has(rec.id)) { pending.get(rec.id)(rec); pending.delete(rec.id); }
      if (rec.type === 'response' && rec.command === 'get_state' && rec.data && rec.data.sessionFile) {
        if (!deletedSessions.has(rec.data.sessionFile)) {
          const cfg = loadCfg(); if (cfg.lastSession !== rec.data.sessionFile) { cfg.lastSession = rec.data.sessionFile; saveCfg(cfg); }
        }
      }
      send(rec);
    }
  });
  pi.stderr.setEncoding('utf8');
  pi.stderr.on('data', d => { if (!/UNDICI|trace-warnings/.test(d)) send({ type: 'stderr', text: d }); });
  pi.on('exit', code => { send({ type: 'pi_exit', code }); pi = null; });
  return { ok: true, cwd: c.cwd || app.getPath('home') };
}
function stopPi() { if (pi) { try { pi.stdin.end(); pi.kill(); } catch {} pi = null; } }
const ALLOWED = new Set(['prompt', 'steer', 'follow_up', 'abort', 'clear_queue', 'new_session', 'switch_session', 'get_state', 'get_messages', 'get_session_stats', 'get_available_models', 'set_model', 'set_thinking_level', 'compact', 'get_commands', 'set_session_name']);
function sendCommand(cmd) {
  const id = 'req-' + (++seq);
  return new Promise(resolve => {
    pending.set(id, resolve);
    try { pi.stdin.write(JSON.stringify({ id, ...cmd }) + '\n'); } catch (e) { pending.delete(id); resolve({ success: false, error: String(e) }); return; }
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); resolve({ success: false, error: 'timeout' }); } }, 60000);
  });
}
async function command(cmd) {
  if (!ALLOWED.has(cmd.type)) return { success: false, error: '不允许的命令: ' + cmd.type };
  if (!pi) await startPi();
  if (cmd.type === 'switch_session') {
    const target = cmd.sessionPath || '';
    if (!isPathInDir(target, sessionsDir()) || !isValidSessionFile(target)) {
      // Corrupt/missing session file: Pi would throw "Session file is not
      // a valid pi session". Quarantine the bad file (renamed, not
      // deleted) and gracefully start a new session instead.
      const moved = isPathInDir(target, sessionsDir()) ? quarantineSessionFile(target) : null;
      const cfg = loadCfg(); if (samePath(cfg.lastSession, target)) { cfg.lastSession = ''; saveCfg(cfg); }
      const r = await sendCommand({ type: 'new_session' });
      if (r && r.success) {
        r.data = { ...(r.data || {}), recoveredFromCorruptSession: true,
          note: '那个会话文件已损坏，已为你新开一个对话' + (moved ? '（原文件已改名保留）' : '') };
      }
      return r;
    }
  }
  if (cmd.type === 'switch_session') forgetDeleted(cmd.sessionPath || '');
  return sendCommand(cmd);
}

function listSessions() {
  const dir = sessionsDir(); const out = [];
  let files = []; try { files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')); } catch { return out; }
  for (const f of files) {
    const p = path.join(dir, f);
    try {
      const st = fs.statSync(p); if (!st.size) continue;
      if (!isValidSessionFile(p)) continue; // corrupt/torn: Pi cannot open it, keep it out of the list
      const lines = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean);
      let title = '', cwd = '', name = '';
      for (const line of lines.slice(0, 200)) {
        let e; try { e = JSON.parse(line); } catch { continue; }
        if (e.type === 'session') cwd = e.cwd || '';
        if (e.type === 'session_info' && e.name) name = e.name;
        if (!title && e.type === 'message' && e.message && e.message.role === 'user') {
          const c = e.message.content;
          title = (typeof c === 'string' ? c : (c || []).filter(b => b.type === 'text').map(b => b.text).join(' ')).trim();
        }
        if (title && name) break;
      }
      out.push({ path: p, title: (name || title || '新对话').slice(0, 60), cwd, mtime: st.mtimeMs });
    } catch {}
  }
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, 100);
}

const IGNORED = new Set(['node_modules', '.git', 'dist', '.next', '__pycache__', '.venv', 'target']);
function fileTree(root, depth) {
  depth = depth || 0;
  if (depth > 4) return [];
  let entries = []; try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter(e => !IGNORED.has(e.name) && e.name.indexOf('.DS_') !== 0)
    .sort((a, b) => (Number(b.isDirectory()) - Number(a.isDirectory())) || a.name.localeCompare(b.name))
    .slice(0, 200)
    .map(e => e.isDirectory()
      ? { name: e.name, path: path.join(root, e.name), dir: true, children: fileTree(path.join(root, e.name), depth + 1) }
      : { name: e.name, path: path.join(root, e.name), dir: false });
}

/* ---------- extensions / skills / packages manager ---------- */
function parseFrontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---/); const out = {};
  if (m) for (const line of m[1].split('\n')) { const kv = line.match(/^([\w-]+):\s*(.*)$/); if (kv) out[kv[1]] = kv[2].trim(); }
  return out;
}
function scanExtensions(base, scope) {
  const out = [];
  for (const [dir, enabled] of [[path.join(base, 'extensions'), true], [path.join(base, 'extensions-disabled'), false]]) {
    let entries = []; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isFile() && /\.(js|ts|mjs)$/.test(e.name)) out.push({ kind: 'extension', name: e.name, path: p, scope, enabled, builtin: e.name === 'fingo-permission.js' });
      else if (e.isDirectory() && ['index.js', 'index.ts'].some(f => fs.existsSync(path.join(p, f)))) out.push({ kind: 'extension', name: e.name, path: p, scope, enabled });
    }
  }
  return out;
}
function scanSkills(base, scope) {
  const out = [];
  for (const [dir, enabled] of [[path.join(base, 'skills'), true], [path.join(base, 'skills-disabled'), false]]) {
    let entries = []; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const mdPath = path.join(dir, e.name, 'SKILL.md');
      if (!fs.existsSync(mdPath)) continue;
      let fm = {}; try { fm = parseFrontmatter(fs.readFileSync(mdPath, 'utf8').slice(0, 4000)); } catch {}
      out.push({ kind: 'skill', name: fm.name || e.name, desc: fm.description || '', path: path.join(dir, e.name), scope, enabled });
    }
  }
  return out;
}
function listPlugins() {
  const c = loadCfg();
  const items = [...scanExtensions(agentDir(), 'user'), ...scanSkills(agentDir(), 'user')];
  if (c.cwd && fs.existsSync(path.join(c.cwd, '.pi'))) {
    items.push(...scanExtensions(path.join(c.cwd, '.pi'), 'project'), ...scanSkills(path.join(c.cwd, '.pi'), 'project'));
  }
  let packages = [];
  try { packages = JSON.parse(fs.readFileSync(path.join(agentDir(), 'settings.json'), 'utf8')).packages || []; } catch {}
  const disabledPkgs = c.disabledPackages || [];
  const pkgItems = [...packages.map(p => ({ kind: 'package', name: typeof p === 'string' ? p : p.source, path: '', scope: 'user', enabled: true })),
    ...disabledPkgs.map(p => ({ kind: 'package', name: typeof p === 'string' ? p : p.source, path: '', scope: 'user', enabled: false }))];
  return { items, packages: pkgItems };
}
function pluginBase(item) { return item.scope === 'project' ? path.join(loadCfg().cwd, '.pi') : agentDir(); }
function togglePlugin(item) {
  if (item.builtin) return { ok: false, error: '内置权限扩展不能停用' };
  if (item.kind === 'package') {
    const c = loadCfg(); c.disabledPackages = c.disabledPackages || [];
    const sPath = path.join(agentDir(), 'settings.json');
    let settings = {}; try { settings = JSON.parse(fs.readFileSync(sPath, 'utf8')); } catch {}
    settings.packages = settings.packages || [];
    const key = p => (typeof p === 'string' ? p : p.source);
    if (item.enabled) { const found = settings.packages.find(p => key(p) === item.name); settings.packages = settings.packages.filter(p => key(p) !== item.name); if (found) c.disabledPackages.push(found); }
    else { const found = c.disabledPackages.find(p => key(p) === item.name); c.disabledPackages = c.disabledPackages.filter(p => key(p) !== item.name); if (found) settings.packages.push(found); }
    saveCfg(c); fs.writeFileSync(sPath, JSON.stringify(settings, null, 2));
    return { ok: true };
  }
  const base = pluginBase(item);
  const sub = item.kind === 'skill' ? 'skills' : 'extensions';
  const from = item.path;
  const to = path.join(base, item.enabled ? sub + '-disabled' : sub, path.basename(item.path));
  if (!from.startsWith(base)) return { ok: false, error: '路径不在插件目录内' };
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(from, to);
  return { ok: true };
}
function deletePlugin(item) {
  if (item.builtin) return { ok: false, error: '内置扩展不能删除' };
  if (item.kind === 'package') {
    const c = loadCfg();
    const sPath = path.join(agentDir(), 'settings.json');
    let settings = {}; try { settings = JSON.parse(fs.readFileSync(sPath, 'utf8')); } catch {}
    const key = p => (typeof p === 'string' ? p : p.source);
    settings.packages = (settings.packages || []).filter(p => key(p) !== item.name);
    c.disabledPackages = (c.disabledPackages || []).filter(p => key(p) !== item.name);
    saveCfg(c); fs.writeFileSync(sPath, JSON.stringify(settings, null, 2));
    return { ok: true };
  }
  if (!item.path.startsWith(pluginBase(item))) return { ok: false, error: '路径不在插件目录内' };
  fs.rmSync(item.path, { recursive: true, force: true });
  return { ok: true };
}
function viewPlugin(item) {
  try {
    if (item.kind === 'skill') return { ok: true, text: fs.readFileSync(path.join(item.path, 'SKILL.md'), 'utf8').slice(0, 30000), md: true };
    if (item.kind === 'extension') {
      const f = fs.statSync(item.path).isDirectory() ? ['index.js', 'index.ts'].map(x => path.join(item.path, x)).find(x => fs.existsSync(x)) : item.path;
      return { ok: true, text: fs.readFileSync(f, 'utf8').slice(0, 30000), md: false };
    }
    return { ok: false, error: '包没有可直接查看的文件，启用后在斜杠命令里看它注册的命令' };
  } catch (e) { return { ok: false, error: String(e) }; }
}
function piCli(args) {
  return new Promise(resolve => {
    const cli = path.join(__dirname, '..', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js').replace('app.asar', 'app.asar.unpacked');
    const p = spawn(process.execPath, [cli, ...args, '--agent-dir', agentDir()], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true });
    let out = '';
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
    const timer = setTimeout(() => { p.kill(); resolve({ ok: false, output: out + '\n超时' }); }, 180000);
    p.on('exit', code => { clearTimeout(timer); resolve({ ok: code === 0, output: out.slice(-3000) }); });
  });
}
async function installLocal() {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'openFile'] });
  if (r.canceled) return null;
  const src = r.filePaths[0];
  try {
    if (fs.statSync(src).isFile() && /\.(js|ts|mjs)$/.test(src)) {
      const dest = path.join(agentDir(), 'extensions', path.basename(src));
      fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(src, dest);
      return { ok: true, output: '扩展已装到 ' + dest };
    }
    if (fs.existsSync(path.join(src, 'SKILL.md'))) {
      const fm = parseFrontmatter(fs.readFileSync(path.join(src, 'SKILL.md'), 'utf8').slice(0, 4000));
      const name = (fm.name || path.basename(src)).replace(/[^\w-]/g, '-');
      const dest = path.join(agentDir(), 'skills', name);
      fs.cpSync(src, dest, { recursive: true });
      return { ok: true, output: '技能已装到 ' + dest + '，用 /skill:' + name + ' 调用' };
    }
    // Pi package directory (extensions/ skills/ prompts/ or pi manifest)
    return await piCli(['install', src]);
  } catch (e) { return { ok: false, output: String(e) }; }
}

app.whenReady().then(() => {
  win = new BrowserWindow({
    width: 1280, height: 840, minWidth: 900, minHeight: 600, backgroundColor: '#0b0a09', title: 'Fingo Code',
    // Frameless: the renderer draws an integrated glass titlebar (app menu,
    // panel toggles, min/max/close) instead of the OS title bar, DSH-style.
    // thickFrame stays on (default) so Windows resize edges / snap still work.
    frame: false,
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.webContents.on('console-message', (_e, _l, msg) => { if (process.env.FINGO_SCREENSHOT) console.log('[renderer]', msg); });
  if (process.env.FINGO_SCREENSHOT) {
    win.webContents.once('did-finish-load', () => setTimeout(async () => {
      const view = process.env.FINGO_SCREENSHOT_VIEW || (process.env.FINGO_SCREENSHOT_PLUGINS ? 'plugins' : 'chat');
      if (view === 'plugins') { await win.webContents.executeJavaScript("document.getElementById('openPlugins').click()"); await new Promise(r => setTimeout(r, 1200)); }
      else if (view === 'theme') { await win.webContents.executeJavaScript("document.getElementById('railTheme').click()"); await new Promise(r => setTimeout(r, 800)); }
      else if (view === 'files') { await win.webContents.executeJavaScript("document.getElementById('toggleFiles').click()"); await new Promise(r => setTimeout(r, 800)); }
      else if (view === 'settings' || view === 'settings-perm' || view === 'settings-form') { await win.webContents.executeJavaScript("document.getElementById('openSettings').click()"); await new Promise(r => setTimeout(r, 800)); if (view === 'settings-perm') { await win.webContents.executeJavaScript("document.querySelector('[data-pane=perm]').click()"); await new Promise(r => setTimeout(r, 300)); await win.webContents.executeJavaScript("document.getElementById('permBtn').click()"); await new Promise(r => setTimeout(r, 400)); } if (view === 'settings-form') { await win.webContents.executeJavaScript("document.querySelector('#profileList .profile .edit').click();document.querySelector('.set-main').scrollTop=9999"); await new Promise(r => setTimeout(r, 500)); } }
      else if (view === 'sessions-models') {
        // Click the second session: its own model must take over the picker
        // while the first session keeps its different model label.
        await win.webContents.executeJavaScript("document.querySelectorAll('#sessions .sess')[1].click()");
        await new Promise(r => setTimeout(r, 2500));
        await win.webContents.executeJavaScript("[...document.querySelectorAll('#sessions .sess')].find(e=>e.textContent.includes('会话 A')).click()");
        await new Promise(r => setTimeout(r, 2500));
      }
      else if (view === 'attachments' || view === 'perm-menu' || view === 'output-files') {
        await win.webContents.executeJavaScript(`(function(){
          document.getElementById('col').innerHTML='';
          addUser('看一下这张截图，帮我改这个页面');
          addAssistant('好，我看完了。改好的文件在这里，直接预览就行：');
          addOutputCard({name:'login.html', path:(cfg.cwd||'')+'/login.html', size:4820, mtime:Date.now()});
          addOutputCard({name:'notes.md', path:(cfg.cwd||'')+'/notes.md', size:1260, mtime:Date.now()});
          addAttachment({name:'screenshot.png', size:184320, mime:'image/png', kind:'image', data:'', dataUrl:'data:image/svg+xml;base64,'+btoa('<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"><rect width="72" height="72" rx="14" fill="#cda45e"/><circle cx="36" cy="30" r="13" fill="#221806"/><rect x="14" y="50" width="44" height="8" rx="4" fill="#221806"/></svg>')});
          addAttachment({name:'需求说明.md', size:2048, mime:'text/markdown', kind:'text', text:'# 需求'});
          addAttachment({name:'data.zip', size:5242880, mime:'application/zip', kind:'file', path:'C:/Users/123/data.zip'});
          document.getElementById('log').scrollTop = document.getElementById('log').scrollHeight;
        })()`);
        if (view === 'perm-menu') await win.webContents.executeJavaScript("document.getElementById('permPill').click()");
        if (view === 'output-files') await win.webContents.executeJavaScript("document.querySelector('.output-card .output-actions button').click()");
        await new Promise(r => setTimeout(r, 900));
      }
      else if (view === 'chat-demo' || view === 'picker' || view === 'chat-bottom') {
        await win.webContents.executeJavaScript(`(function(){
          document.getElementById('col').innerHTML='';
          addUser('把登录页的按钮改成胶囊形，顺便跑一下测试');
          addAssistant('好，我先看登录页的样式。\\n\\n- 按钮圆角改到 **980px**\\n- 保留原来的黄铜色\\n\\n\\x60\\x60\\x60css\\n.btn { border-radius: 980px; }\\n\\x60\\x60\\x60');
          const c = addToolCard('demo1','edit',{path:'src/login.css',oldText:'.btn {\\n  border-radius: 8px;\\n  padding: 10px 20px;\\n}',newText:'.btn {\\n  border-radius: 980px;\\n  padding: 10px 24px;\\n}'});
          c.open = true; c.classList.add('done');
          const b = addToolCard('demo2','bash',{command:'npm test'});
          finishToolCard('demo2',{content:[{type:'text',text:'12 passed, 0 failed'}]},false);
          addAssistant('改完了，测试全过。');
          document.getElementById('log').scrollTop = ${JSON.stringify(view)} === 'chat-bottom' ? document.getElementById('log').scrollHeight : 0;
        })()`);
        if (view === 'picker') await win.webContents.executeJavaScript("document.getElementById('log').scrollTop=document.getElementById('log').scrollHeight;document.querySelector('#modelPick .picker-btn').click()");
        await new Promise(r => setTimeout(r, 600));
      }
      try { const img = await win.webContents.capturePage(); fs.writeFileSync(process.env.FINGO_SCREENSHOT, img.toPNG()); console.log('screenshot saved'); } catch (e) { console.log('screenshot failed', e); }
      app.quit();
    }, 3500));
  }
  const sendWinState = () => { if (win && !win.isDestroyed()) win.webContents.send('win-state', { maximized: win.isMaximized() }); };
  win.on('maximize', sendWinState);
  win.on('unmaximize', sendWinState);
  win.on('closed', () => { stopPi(); win = null; });
});
app.on('window-all-closed', () => app.quit());

ipcMain.handle('models:fetch', async (_e, baseUrl, apiKey) => {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) return { ok: false, error: 'Base URL 不对，先填 https://…/v1 这样的地址' };
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    let res;
    try {
      res = await fetch(base + '/models', { headers: apiKey ? { Authorization: 'Bearer ' + String(apiKey).trim() } : {}, signal: ctrl.signal });
    } finally { clearTimeout(timer); }
    if (!res.ok) return { ok: false, error: '获取失败（HTTP ' + res.status + '），检查 Base URL 和 API Key，或手动添加模型' };
    const models = supplementCatalog(base, parseModelCatalog(await res.json()));
    if (!models.length) return { ok: false, error: '接口没返回模型列表，可以手动添加' };
    return { ok: true, models };
  } catch (e) {
    return { ok: false, error: '获取失败：' + (e && e.name === 'AbortError' ? '请求超时' : String(e && e.message || e)) + '，可以手动添加模型' };
  }
});
/* ---------- attachments + output files ---------- */
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', pdf: 'application/pdf', html: 'text/html', htm: 'text/html', txt: 'text/plain', md: 'text/markdown', json: 'application/json', csv: 'text/csv' };
const TEXT_EXT = new Set(['txt', 'md', 'markdown', 'json', 'jsonl', 'csv', 'tsv', 'xml', 'html', 'htm', 'css', 'scss', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'java', 'c', 'h', 'cpp', 'hpp', 'cs', 'go', 'rs', 'rb', 'php', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'log', 'sql', 'vue', 'svelte']);
const extOf = p => path.extname(String(p || '')).slice(1).toLowerCase();
function readAttachment(p) {
  const st = fs.statSync(p);
  if (!st.isFile()) return null;
  const ext = extOf(p), mime = MIME[ext] || 'application/octet-stream';
  const base = { name: path.basename(p), path: p, size: st.size, mime, ext };
  if (mime.startsWith('image/') && ext !== 'svg' && st.size <= 10 * 1024 * 1024) {
    const data = fs.readFileSync(p).toString('base64');
    return { ...base, kind: 'image', data, dataUrl: 'data:' + mime + ';base64,' + data };
  }
  if ((TEXT_EXT.has(ext) || mime.startsWith('text/')) && st.size <= 512 * 1024) {
    return { ...base, kind: 'text', text: fs.readFileSync(p, 'utf8') };
  }
  return { ...base, kind: 'file' };
}
function workspaceRoot() { const c = loadCfg(); return c.cwd && fs.existsSync(c.cwd) ? c.cwd : app.getPath('home'); }
function resolveWorkspaceFile(p) {
  const root = workspaceRoot();
  const target = path.isAbsolute(String(p || '')) ? path.resolve(String(p)) : path.resolve(root, String(p || ''));
  return target;
}
ipcMain.handle('attachments:choose', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'], title: '添加附件' });
  if (r.canceled) return [];
  return r.filePaths.map(p => { try { return readAttachment(p); } catch { return null; } }).filter(Boolean);
});
ipcMain.handle('attachments:read', (_e, paths) => (Array.isArray(paths) ? paths.slice(0, 20) : [])
  .map(p => { try { return readAttachment(String(p)); } catch { return null; } }).filter(Boolean));
ipcMain.handle('workspace:open', async () => {
  const root = workspaceRoot();
  const err = await shell.openPath(root);
  return { ok: !err, path: root, error: err || '' };
});
ipcMain.handle('file:preview', (_e, p) => {
  try {
    const target = resolveWorkspaceFile(p);
    const st = fs.statSync(target);
    if (!st.isFile()) return { ok: false, error: '不是文件' };
    const ext = extOf(target), mime = MIME[ext] || 'application/octet-stream';
    const meta = { ok: true, name: path.basename(target), path: target, size: st.size, mtime: st.mtimeMs, ext };
    if (mime.startsWith('image/') && st.size <= 12 * 1024 * 1024) return { ...meta, kind: 'image', dataUrl: 'data:' + mime + ';base64,' + fs.readFileSync(target).toString('base64') };
    if (ext === 'pdf' && st.size <= 20 * 1024 * 1024) return { ...meta, kind: 'pdf', dataUrl: 'data:application/pdf;base64,' + fs.readFileSync(target).toString('base64') };
    if ((ext === 'html' || ext === 'htm') && st.size <= 2 * 1024 * 1024) return { ...meta, kind: 'html', text: fs.readFileSync(target, 'utf8') };
    if ((TEXT_EXT.has(ext) || mime.startsWith('text/')) && st.size <= 1024 * 1024) return { ...meta, kind: 'text', text: fs.readFileSync(target, 'utf8') };
    return { ...meta, kind: 'file' };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});
ipcMain.handle('file:open', async (_e, p) => {
  const target = resolveWorkspaceFile(p);
  if (['exe', 'bat', 'cmd', 'ps1', 'sh', 'msi', 'com', 'scr'].includes(extOf(target))) { shell.showItemInFolder(target); return { ok: true, shown: true }; }
  const err = await shell.openPath(target);
  return { ok: !err, error: err || '' };
});
ipcMain.handle('file:show', (_e, p) => { shell.showItemInFolder(resolveWorkspaceFile(p)); return { ok: true }; });
ipcMain.handle('file:save-as', async (_e, p) => {
  const target = resolveWorkspaceFile(p);
  const r = await dialog.showSaveDialog(win, { defaultPath: path.basename(target), title: '另存为' });
  if (r.canceled || !r.filePath) return { ok: false, canceled: true };
  try { fs.copyFileSync(target, r.filePath); return { ok: true, path: r.filePath }; }
  catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});
ipcMain.handle('fs:recent', (_e, since) => {
  const root = workspaceRoot(), out = [], t0 = Number(since) || 0;
  const walk = (dir, depth) => {
    if (depth > 4 || out.length > 200) return;
    let entries = []; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (IGNORED.has(e.name) || e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile()) {
        try { const st = fs.statSync(p); if (st.mtimeMs >= t0) out.push({ name: e.name, path: p, size: st.size, mtime: st.mtimeMs }); } catch {}
      }
    }
  };
  walk(root, 0);
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, 20);
});
ipcMain.handle('cfg:get', () => loadCfg());
ipcMain.handle('cfg:save', (_e, c, restart) => { const n = normalizeProfiles({ ...loadCfg(), ...c }, c); n.sessionModels = normalizeSessionModels(n.sessionModels, n.profiles); saveCfg(n); return restart ? startPi() : { ok: true }; });
ipcMain.handle('folder:choose', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  if (r.canceled) return null;
  const c = loadCfg(); c.cwd = r.filePaths[0]; c.lastSession = ''; saveCfg(c); await startPi(); return c.cwd;
});
ipcMain.handle('pi:start', () => startPi());
ipcMain.handle('pi:command', (_e, cmd) => command(cmd));
ipcMain.handle('pi:ui-response', (_e, resp) => { if (pi) { try { pi.stdin.write(JSON.stringify({ type: 'extension_ui_response', ...resp }) + '\n'); } catch {} } return true; });
ipcMain.handle('sessions:list', () => listSessions());
ipcMain.handle('sessions:delete', async (_e, p) => {
  if (!isPathInDir(p, sessionsDir())) return { ok: false, error: '会话路径不在会话目录内' };
  // Find out whether Pi is currently appending to this file. Deleting
  // the live session under Pi recreates it headerless (corrupt) on the
  // next message, so move Pi to a new session first. Deleting any
  // other session touches nothing live.
  let currentSession = '';
  if (pi) {
    try { const st = await sendCommand({ type: 'get_state' }); if (st && st.success && st.data) currentSession = st.data.sessionFile || ''; } catch {}
  }
  const plan = planSessionDelete({ target: p, lastSession: loadCfg().lastSession, currentSession });
  deletedSessions.add(p);
  { const c = loadCfg(); c.sessionModels = withoutSessionModel(c.sessionModels, p); if (plan.clearLast) c.lastSession = ''; saveCfg(c); }
  if (plan.needsNewSession && pi) {
    const r = await sendCommand({ type: 'new_session' });
    if (!r || !r.success) { forgetDeleted(p); return { ok: false, wasCurrent: true, error: '无法切换到新对话，未删除当前会话' }; }
  }
  try { fs.unlinkSync(p); }
  catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, wasCurrent: plan.wasCurrent, wasLast: plan.wasLast };
    forgetDeleted(p); return { ok: false, wasCurrent: plan.wasCurrent, error: '删除失败，文件可能被占用，请再试一次' };
  }
  return { ok: true, wasCurrent: plan.wasCurrent, wasLast: plan.wasLast };
});
ipcMain.handle('fs:tree', () => { const c = loadCfg(); return c.cwd && fs.existsSync(c.cwd) ? fileTree(c.cwd) : []; });
ipcMain.handle('clipboard:write', (_e, text) => { clipboard.writeText(String(text)); return true; });
ipcMain.handle('plugins:list', () => listPlugins());
ipcMain.handle('plugins:toggle', async (_e, item) => { const r = togglePlugin(item); if (r.ok) await startPi(); return r; });
ipcMain.handle('plugins:delete', async (_e, item) => { const r = deletePlugin(item); if (r.ok) await startPi(); return r; });
ipcMain.handle('plugins:view', (_e, item) => viewPlugin(item));
ipcMain.handle('plugins:install-local', async () => { const r = await installLocal(); if (r && r.ok) await startPi(); return r; });
ipcMain.handle('plugins:install-source', async (_e, source) => {
  const s = String(source || '').trim();
  if (!/^(npm:|git:|https:\/\/)/.test(s)) return { ok: false, output: '格式：npm:包名 / git:github.com/用户/仓库 / https://github.com/用户/仓库' };
  const r = await piCli(['install', s]);
  if (r.ok) await startPi();
  return r;
});

/* ---------- custom titlebar window controls ---------- */
ipcMain.handle('win:minimize', () => { if (win && !win.isDestroyed()) win.minimize(); return true; });
ipcMain.handle('win:toggle-maximize', () => {
  if (!win || win.isDestroyed()) return false;
  if (win.isMaximized()) win.unmaximize(); else win.maximize();
  return win.isMaximized();
});
ipcMain.handle('win:close', () => { if (win && !win.isDestroyed()) win.close(); return true; });
ipcMain.handle('win:is-maximized', () => !!(win && !win.isDestroyed() && win.isMaximized()));
