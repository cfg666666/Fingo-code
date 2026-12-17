'use strict';
// Multiple API profiles, each holding a catalog of models. Config shape:
//   profiles: [{ id, name, baseUrl, apiKey, model, models: [{ id, name }] }]
//   model = selected model id within that profile's catalog.
//   activeProfileId: id of the profile in use
// Top-level baseUrl/apiKey/model are kept in sync with the active profile
// so older code (and older app versions reading the same config) keep working.
let seq = 0;
function newProfileId() {
  seq += 1;
  return 'p' + Date.now().toString(36) + seq.toString(36) + Math.random().toString(36).slice(2, 7);
}
function cleanModels(models, selected) {
  const out = [];
  const seen = new Set();
  for (const m of Array.isArray(models) ? models : []) {
    const id = String((m && typeof m === 'object' ? m.id : m) || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = m && typeof m === 'object' ? String(m.name || '').trim() : '';
    out.push({ id, name: name || id });
  }
  const sel = String(selected || '').trim();
  if (sel && !seen.has(sel)) out.unshift({ id: sel, name: sel });
  return out;
}
// Infer a display name from the Base URL host:
// a migrated/legacy profile is named after its provider (e.g. Cloudflare).
const PROVIDER_HOSTS = [
  [/api\.cloudflare\.com$/i, 'Cloudflare'],
  [/(dashscope\.aliyuncs\.com|qianwenaiapi\.com)$/i, 'Qwen · 阿里百炼'],
  [/api\.openai\.com$/i, 'OpenAI'],
  [/api\.anthropic\.com$/i, 'Anthropic'],
  [/api\.deepseek\.com$/i, 'DeepSeek'],
  [/api\.moonshot\.(cn|ai)$/i, 'Kimi · Moonshot'],
  [/open\.bigmodel\.cn$/i, 'GLM · 智谱'],
  [/api\.minimax\.(chat|io)$/i, 'MiniMax'],
  [/modelscope\.cn$/i, '魔搭 ModelScope'],
  [/openrouter\.ai$/i, 'OpenRouter'],
  [/api\.siliconflow\.cn$/i, '硅基流动 SiliconFlow'],
  [/^(127\.0\.0\.1|localhost|\[::1\])$/i, '本地 · LM Studio / Bionic'],
];
function inferProviderName(baseUrl) {
  let host = '';
  try { host = new URL(String(baseUrl || '').trim()).hostname; } catch { host = ''; }
  for (const [re, name] of PROVIDER_HOSTS) if (re.test(host)) return name;
  return '自定义接口';
}
function cleanProfile(p, i) {
  p = p && typeof p === 'object' ? p : {};
  const models = cleanModels(p.models, p.model);
  const wanted = String(p.model || '').trim();
  const rawName = String(p.name || '').trim();
  return {
    id: typeof p.id === 'string' && p.id ? p.id : newProfileId(),
    name: (!rawName || rawName === '默认接口') ? inferProviderName(p.baseUrl) : rawName,
    baseUrl: String(p.baseUrl || '').trim(),
    apiKey: String(p.apiKey || '').trim(),
    models,
    model: models.some(m => m.id === wanted) ? wanted : (models[0] ? models[0].id : ''),
  };
}
function normalizeProfiles(cfg, patch) {
  const c = { ...(cfg || {}) };
  let profiles = Array.isArray(c.profiles) ? c.profiles.map(cleanProfile) : [];
  const seen = new Set();
  for (const p of profiles) { if (seen.has(p.id)) p.id = newProfileId(); seen.add(p.id); }
  if (!profiles.length) {
    profiles = [cleanProfile({ baseUrl: c.baseUrl, apiKey: c.apiKey, model: c.model }, 0)];
  }
  let active = profiles.find(p => p.id === c.activeProfileId) || profiles[0];
  if (patch && !Array.isArray(patch.profiles) && typeof patch.model === 'string' && patch.model.trim()) {
    active = cleanProfile({ ...active, model: patch.model.trim() }, 0);
    profiles = profiles.map(p => (p.id === active.id ? active : p));
  }
  c.profiles = profiles;
  c.activeProfileId = active.id;
  c.baseUrl = active.baseUrl;
  c.apiKey = active.apiKey;
  c.model = active.model;
  return c;
}
// Parse an OpenAI-compatible GET /models response into catalog entries.
function parseModelCatalog(json) {
  const arr = Array.isArray(json) ? json : (json && Array.isArray(json.data) ? json.data : []);
  return cleanModels(arr.map(m => ({ id: m && m.id, name: m && (m.name || m.display_name || m.id) })), '');
}
// Cloudflare Workers AI: GET /models only returns a fraction (often just
// gpt-oss), while the chat endpoint accepts the full @cf catalog. Supplement
// a fetch with the known presets so one fetch saves every usable model.
const CF_PRESET_MODELS = [
  '@cf/openai/gpt-oss-120b',
  '@cf/openai/gpt-oss-20b',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/qwen/qwen2.5-coder-32b-instruct',
  '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b',
  '@cf/moonshotai/kimi-k2.5',
].map(id => ({ id, name: id }));
function isCloudflareBase(baseUrl) {
  try { return /(^|\.)api\.cloudflare\.com$/i.test(new URL(String(baseUrl || '').trim()).hostname); } catch { return false; }
}
// Union-merge catalogs: earlier entries keep order/name, later ones append.
// Fetching never drops models the user already saved or added by hand.
function mergeCatalogs(...lists) {
  const out = []; const seen = new Set();
  for (const list of lists) for (const m of cleanModels(list, '')) {
    if (seen.has(m.id)) continue;
    seen.add(m.id); out.push(m);
  }
  return out;
}
function supplementCatalog(baseUrl, fetched) {
  return isCloudflareBase(baseUrl) ? mergeCatalogs(fetched, CF_PRESET_MODELS) : cleanModels(fetched, '');
}
module.exports = { newProfileId, cleanProfile, cleanModels, normalizeProfiles, parseModelCatalog, inferProviderName, CF_PRESET_MODELS, isCloudflareBase, mergeCatalogs, supplementCatalog };
