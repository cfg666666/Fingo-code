// Unit tests: corrupt-session validation/quarantine + CF proxy ECONNRESET
// retry. No Electron, no network beyond loopback mocks.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { isValidSessionContent, isValidSessionFile, quarantineSessionFile, isPathInDir, samePath, planSessionDelete } = require('../src/sessions');
const { createCfProxy, isTransientError } = require('../src/cf-proxy');
const { normalizeProfiles, parseModelCatalog, inferProviderName, mergeCatalogs, supplementCatalog, CF_PRESET_MODELS } = require('../src/profiles');
const { normalizeSessionModels, withSessionModel, withoutSessionModel, resolveSessionModel } = require('../src/session-models');

async function main() {
  // --- session validation (mirrors Pi: first parseable entry = header) ---
  assert.strictEqual(isValidSessionContent('{"type":"session","id":"abc","cwd":"/x"}\n{"type":"message"}\n'), true);
  assert.strictEqual(isValidSessionContent(''), false, 'empty');
  assert.strictEqual(isValidSessionContent('{"type":"sess'), false, 'torn header');
  assert.strictEqual(isValidSessionContent('{"type":"message","message":{}}\n'), false, 'message first');
  assert.strictEqual(isValidSessionContent('{"type":"session"}\n'), false, 'header without id');
  assert.strictEqual(isValidSessionContent('garbage\n{"type":"session","id":"abc"}\n'), true, 'malformed lines skipped like Pi');
  assert.strictEqual(isValidSessionContent('\n\n{"type":"session","id":"abc"}'), true, 'blank lines skipped');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fingo-sess-'));
  const good = path.join(dir, 'good.jsonl');
  const bad = path.join(dir, 'bad.jsonl');
  fs.writeFileSync(good, '{"type":"session","id":"abc"}\n');
  fs.writeFileSync(bad, '{"type":"sess');
  assert.strictEqual(isValidSessionFile(good), true);
  assert.strictEqual(isValidSessionFile(bad), false);
  assert.strictEqual(isValidSessionFile(path.join(dir, 'missing.jsonl')), false);
  assert.strictEqual(isPathInDir(good, dir), true);
  assert.strictEqual(isPathInDir(path.join(dir, '..', 'evil.jsonl'), dir), false);

  const moved = quarantineSessionFile(bad, Date.parse('2026-12-16T14:52:57Z'));
  assert.ok(moved && moved.includes('.corrupt-') && !moved.endsWith('.jsonl'), 'quarantined name drops out of *.jsonl');
  assert.strictEqual(fs.existsSync(bad), false);
  assert.strictEqual(fs.readFileSync(moved, 'utf8'), '{"type":"sess', 'bytes preserved, not deleted');
  assert.strictEqual(quarantineSessionFile(bad), null, 'missing file -> null');
  // --- delete planning: other vs last vs current ---
  const A = path.join(dir, 'a.jsonl'), B = path.join(dir, 'b.jsonl');
  assert.deepStrictEqual(planSessionDelete({ target: B, lastSession: A, currentSession: A }),
    { wasLast: false, wasCurrent: false, clearLast: false, needsNewSession: false }, 'delete other: touch nothing live');
  assert.deepStrictEqual(planSessionDelete({ target: A, lastSession: A, currentSession: B }),
    { wasLast: true, wasCurrent: false, clearLast: true, needsNewSession: false }, 'delete last (not current): clear last only');
  assert.deepStrictEqual(planSessionDelete({ target: A, lastSession: A, currentSession: A }),
    { wasLast: true, wasCurrent: true, clearLast: true, needsNewSession: true }, 'delete current: new session first');
  assert.deepStrictEqual(planSessionDelete({ target: A, lastSession: A, currentSession: '' }),
    { wasLast: true, wasCurrent: true, clearLast: true, needsNewSession: true }, 'current unknown + is last: assume current');
  assert.strictEqual(samePath('C:\\Users\\123\\a.jsonl', 'c:/users/123/A.jsonl', 'win32'), true, 'win case/separator-insensitive');
  assert.strictEqual(samePath(A, B), false);
  assert.strictEqual(samePath('', A), false);
  console.log('sessions OK');

  // --- API profiles: legacy migration, multi-profile, model patch ---
  const legacy = normalizeProfiles({ baseUrl: 'https://api.example.com/v1', apiKey: 'k1', model: 'm1' });
  assert.strictEqual(legacy.profiles.length, 1, 'legacy becomes one profile');
  assert.strictEqual(legacy.profiles[0].name, '自定义接口', 'no 默认接口 naming');
  assert.strictEqual(inferProviderName('https://api.cloudflare.com/client/v4/accounts/x/ai/v1'), 'Cloudflare');
  assert.strictEqual(inferProviderName('https://dashscope.aliyuncs.com/compatible-mode/v1'), 'Qwen · 阿里百炼');
  const renamed = normalizeProfiles({ profiles: [{ id: 'cf', name: '默认接口', baseUrl: 'https://api.cloudflare.com/client/v4/accounts/x/ai/v1', apiKey: 'k', model: '@cf/openai/gpt-oss-120b' }], activeProfileId: 'cf' });
  assert.strictEqual(renamed.profiles[0].name, 'Cloudflare', 'existing 默认接口 renamed by provider');
  assert.strictEqual(legacy.baseUrl, 'https://api.example.com/v1');
  assert.strictEqual(legacy.activeProfileId, legacy.profiles[0].id);
  const multi = normalizeProfiles({ profiles: [
    { id: 'a', name: '甲', baseUrl: 'https://a/v1', apiKey: 'ka', model: 'ma' },
    { id: 'b', name: '乙', baseUrl: 'https://b/v1', apiKey: 'kb', model: 'mb' },
  ], activeProfileId: 'b', baseUrl: 'stale', apiKey: 'stale', model: 'stale' });
  assert.strictEqual(multi.baseUrl, 'https://b/v1', 'top-level syncs to active profile');
  assert.strictEqual(multi.model, 'mb');
  const patched = normalizeProfiles(multi, { model: 'mb2' });
  assert.strictEqual(patched.profiles[1].model, 'mb2', 'bare model patch edits active profile');
  assert.strictEqual(patched.profiles[0].model, 'ma', 'other profile untouched');
  const gone = normalizeProfiles({ profiles: [{ id: 'x', name: '', baseUrl: '', apiKey: '', model: '' }], activeProfileId: 'deleted-id' });
  assert.strictEqual(gone.activeProfileId, 'x', 'missing active falls back to first');
  assert.strictEqual(gone.profiles[0].name, '自定义接口', 'blank name gets fallback');
  const empty = normalizeProfiles({});
  assert.strictEqual(empty.profiles.length, 1, 'fresh config gets one empty profile');
  assert.strictEqual(empty.model, '', 'no vendor default model');
  assert.deepStrictEqual(legacy.profiles[0].models, [{ id: 'm1', name: 'm1' }], 'single model migrates to catalog');
  const catalog = normalizeProfiles({ profiles: [{ id: 'q', name: '千问', baseUrl: 'https://q/v1', apiKey: 'k', model: 'deepseek-v4-pro', models: [
    { id: 'deepseek-v3.2', name: 'DeepSeek V3.2' }, { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }, { id: 'deepseek-v4-pro', name: 'dup' }, { id: ' ', name: 'blank' },
  ] }], activeProfileId: 'q' });
  assert.strictEqual(catalog.profiles[0].models.length, 2, 'catalog deduped');
  assert.strictEqual(catalog.model, 'deepseek-v4-pro', 'selected model kept');
  const fetched = parseModelCatalog({ data: [{ id: 'qwen-max' }, { id: 'qwen-plus', name: 'Qwen Plus' }] });
  assert.deepStrictEqual(fetched, [{ id: 'qwen-max', name: 'qwen-max' }, { id: 'qwen-plus', name: 'Qwen Plus' }], '/models parse');
  const cfFetched = supplementCatalog('https://api.cloudflare.com/client/v4/accounts/x/ai/v1', [{ id: '@cf/openai/gpt-oss-120b', name: 'GPT OSS' }]);
  assert.strictEqual(cfFetched.length, CF_PRESET_MODELS.length, 'CF fetch supplemented with presets');
  assert.strictEqual(cfFetched[0].name, 'GPT OSS', 'fetched entry keeps its name');
  assert.ok(cfFetched.some(m => m.id === '@cf/qwen/qwen2.5-coder-32b-instruct'), 'CF preset coder present');
  assert.strictEqual(supplementCatalog('https://api.deepseek.com/v1', fetched).length, 2, 'non-CF fetch untouched');
  assert.deepStrictEqual(mergeCatalogs([{ id: 'a', name: 'A' }], [{ id: 'a', name: 'dup' }, { id: 'b', name: 'b' }]),
    [{ id: 'a', name: 'A' }, { id: 'b', name: 'b' }], 'fetch union keeps saved models');
  console.log('profiles OK');

  // --- per-session model: independent picks, fallback, cleanup ---
  const profs = [{ id: 'a' }, { id: 'b' }];
  let sm = {};
  sm = withSessionModel(sm, '/s/one.jsonl', { profileId: 'a', model: 'ma', thinkingLevel: 'low' });
  sm = withSessionModel(sm, '/s/two.jsonl', { profileId: 'b', model: 'mb', thinkingLevel: 'high' });
  assert.strictEqual(sm['/s/one.jsonl'].model, 'ma', 'session one keeps its model');
  assert.strictEqual(sm['/s/two.jsonl'].model, 'mb', 'session two independent');
  sm = withSessionModel(sm, '/s/one.jsonl', { profileId: 'b', model: 'mb2', thinkingLevel: 'off' });
  assert.strictEqual(sm['/s/two.jsonl'].model, 'mb', 'changing one session leaves the other');
  assert.strictEqual(sm['/s/two.jsonl'].thinkingLevel, 'high', 'thinking independent too');
  assert.strictEqual(sm['/s/one.jsonl'].thinkingLevel, 'low', 'legacy off migrates to low');
  assert.deepStrictEqual(Object.keys(sm), ['/s/two.jsonl', '/s/one.jsonl'], 'touched session moves to most-recent');
  assert.strictEqual(resolveSessionModel(sm, '/s/new.jsonl', { profileId: 'b', model: 'mb2', thinkingLevel: 'off' }).model, 'mb2', 'new session defaults to last used');
  const cleaned = normalizeSessionModels({ '/s/x.jsonl': { profileId: 'gone', model: 'm' }, '/s/y.jsonl': { profileId: 'a', model: 'ma', thinkingLevel: 'bogus' }, '/s/z.jsonl': null }, profs);
  assert.deepStrictEqual(Object.keys(cleaned), ['/s/y.jsonl'], 'deleted profile / junk entries dropped');
  assert.strictEqual(cleaned['/s/y.jsonl'].thinkingLevel, 'medium', 'bad thinking level falls back');
  assert.deepStrictEqual(withoutSessionModel(sm, '/s/one.jsonl'), { '/s/two.jsonl': sm['/s/two.jsonl'] }, 'delete removes only that session');
  console.log('session-models OK');

  // --- proxy transient classification ---
  assert.strictEqual(isTransientError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })), true);
  assert.strictEqual(isTransientError(new Error('socket hang up')), true);
  assert.strictEqual(isTransientError(Object.assign(new Error('bad request'), { code: 'EINVAL' })), false);

  // --- proxy retries resets before headers, then succeeds ---
  let hits = 0;
  const upstream = http.createServer((req, res) => {
    hits++;
    if (hits <= 2) { req.socket.destroy(); return; } // simulate ECONNRESET
    let body = ''; req.on('data', d => body += d); req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, hits, echo: JSON.parse(body).model }));
    });
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const proxy = createCfProxy(() => 'http://127.0.0.1:' + upstream.address().port + '/v1', { retryDelaysMs: [0, 0] });
  const port = await proxy.listen();
  const post = () => new Promise((resolve, reject) => {
    const data = JSON.stringify({ model: '@cf/openai/gpt-oss-120b', messages: [{ role: 'user', content: 'hi' }] });
    const req = http.request({ hostname: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, res => {
      let b = ''; res.on('data', d => b += d); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', reject); req.end(data);
  });
  const r1 = await post();
  assert.strictEqual(r1.status, 200, 'reset x2 then success: ' + r1.body);
  assert.strictEqual(JSON.parse(r1.body).hits, 3, 'exactly 3 attempts');

  // --- proxy gives up after retries with a friendly 502 ---
  hits = 0;
  upstream.removeAllListeners('request');
  upstream.on('request', req => { hits++; req.socket.destroy(); });
  const r2 = await post();
  assert.strictEqual(r2.status, 502);
  assert.strictEqual(hits, 3, 'no infinite retry');
  const msg = JSON.parse(r2.body).error.message;
  assert.ok(/已自动重试 2 次/.test(msg), 'friendly message: ' + msg);
  console.log('proxy OK');

  proxy.server.close(); upstream.close();
  console.log('UNIT OK');
}

main().then(() => process.exit(0), e => { console.error('UNIT FAIL', e); process.exit(1); });
