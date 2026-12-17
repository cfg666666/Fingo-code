// RPC smoke test: handshake + v0.2 commands (sessions/stats/models) + permission
// extension loads without error. No model call, no cost.
const { spawn } = require('child_process');
const path = require('path'), fs = require('fs'), os = require('os');
const cli = path.join(__dirname, '..', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
if (!fs.existsSync(cli)) { console.log('SKIP: pi not installed (run npm install)'); process.exit(0); }
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fingo-pi-'));
const sessionsDir = path.join(agentDir, 'sessions');
fs.mkdirSync(path.join(agentDir, 'extensions'), { recursive: true });
fs.mkdirSync(sessionsDir, { recursive: true });
fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ enableAnalytics: false }));
// Catalog model exactly as main.js writes it: reasoning:true + full level map.
fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { 'fingo-custom': {
  baseUrl: 'https://example.invalid/v1', api: 'openai-completions', apiKey: 'none',
  models: [{ id: 'demo-model', reasoning: true, thinkingLevelMap: { off: 'none', low: 'low', medium: 'medium', high: 'high' } }],
} } }));
// Same permission extension main.js writes (extracted shape, kept in sync manually)
fs.writeFileSync(path.join(agentDir, 'extensions', 'fingo-permission.js'), [
  'export default function (pi) {',
  '  pi.on("tool_call", async (event, ctx) => {',
  '    if (process.env.FINGO_PERMISSION !== "ask") return;',
  '    if (!["bash", "write", "edit"].includes(event.toolName)) return;',
  '    const ok = await ctx.ui.confirm("允许执行？", event.toolName);',
  '    if (!ok) return { block: true, reason: "denied" };',
  '  });',
  '}',
].join('\n'));
// Spawn Pi exactly like the packaged app: Electron's bundled Node, never system node
// (Electron 33 bundled Node 20 -> enableCompileCache crash; Electron >=39 bundles Node >=22.19).
const electronBin = require('electron');
const p = spawn(electronBin, [cli, '--mode', 'rpc', '--offline', '--agent-dir', agentDir, '--session-dir', sessionsDir, '--provider', 'fingo-custom', '--model', 'demo-model'],
  { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PI_OFFLINE: '1', FINGO_PERMISSION: 'ask' } });
const want = { 'smoke-1': 'get_state', 'smoke-2': 'get_session_stats', 'smoke-3': 'get_available_models', 'smoke-4': 'get_messages', 'smoke-5': 'new_session', 'smoke-6': 'get_commands', 'think-low': 'set_thinking_level', 'think-medium': 'set_thinking_level', 'think-high': 'set_thinking_level', 'think-state': 'get_state' };
const got = {};
let buf = '', extError = '';
const timer = setTimeout(() => { console.log('FAIL timeout got=' + Object.keys(got).join(',')); p.kill(); process.exit(1); }, 25000);
p.stdout.setEncoding('utf8');
p.stdout.on('data', d => {
  buf += d; let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (r.type === 'extension_error') extError = r.error || 'extension_error';
    if (r.type === 'response' && want[r.id]) {
      got[r.id] = r;
      if (Object.keys(got).length === Object.keys(want).length) {
        clearTimeout(timer);
        const thinkOk = ['low','medium','high'].every(l => got['think-' + l] && got['think-' + l].success) && got['think-state'].data && got['think-state'].data.thinkingLevel === 'high';
        const ok = Object.values(got).every(x => x.success) && thinkOk && !extError;
        console.log('RPC OK state=' + got['smoke-1'].success + ' sessionFile=' + Boolean(got['smoke-1'].data && got['smoke-1'].data.sessionFile)
          + ' stats=' + got['smoke-2'].success + ' models=' + got['smoke-3'].success
          + ' messages=' + got['smoke-4'].success + ' new_session=' + got['smoke-5'].success
          + ' commands=' + got['smoke-6'].success + ' thinking=low/medium/high:' + thinkOk + ' extError=' + (extError || 'none'));
        p.stdin.end(); setTimeout(() => process.exit(ok ? 0 : 1), 500);
      }
    }
  }
});
p.stderr.on('data', d => { if (!/UNDICI|trace-warnings|No models/.test(d)) process.stderr.write('[pi stderr] ' + d); });
Object.entries(want).forEach(([id, type], i) => setTimeout(() => {
  const cmd = { id, type };
  if (id.startsWith('think-') && id !== 'think-state') cmd.level = id.slice(6);
  p.stdin.write(JSON.stringify(cmd) + '\n');
}, 200 * (i + 1)));
