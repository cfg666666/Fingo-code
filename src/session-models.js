'use strict';
// Per-session model selection: each chat session remembers its own
// { profileId, model, thinkingLevel }, independent of other sessions.
// Stored in config as sessionModels: { [sessionFilePath]: selection }.
// The top-level activeProfileId/model/thinkingLevel remain the "last
// used" default that brand-new sessions start with.
const THINKING_LEVELS = ['low', 'medium', 'high'];
// Legacy 'off' (思考 关, removed from UI) migrates to 'low'.
const normalizeThinkingLevel = v => v === 'off' ? 'low' : (THINKING_LEVELS.includes(v) ? v : 'medium');
const MAX_ENTRIES = 200;

function cleanSelection(v, profiles) {
  if (!v || typeof v !== 'object') return null;
  const profileId = String(v.profileId || '').trim();
  const model = String(v.model || '').trim();
  if (!profileId || !model) return null;
  if (Array.isArray(profiles) && profiles.length && !profiles.some(p => p && p.id === profileId)) return null;
  return {
    profileId,
    model,
    thinkingLevel: normalizeThinkingLevel(v.thinkingLevel),
  };
}

function normalizeSessionModels(map, profiles) {
  const out = {};
  if (!map || typeof map !== 'object' || Array.isArray(map)) return out;
  for (const [path, v] of Object.entries(map)) {
    const sel = cleanSelection(v, profiles);
    if (path && sel) out[path] = sel;
  }
  return pruneSessionModels(out);
}

// Keep the most recent MAX_ENTRIES (insertion order = last touched,
// because withSessionModel re-inserts the key it updates).
function pruneSessionModels(map, keepPath) {
  const keys = Object.keys(map);
  if (keys.length <= MAX_ENTRIES) return map;
  const out = { ...map };
  for (const k of keys) {
    if (Object.keys(out).length <= MAX_ENTRIES) break;
    if (k !== keepPath) delete out[k];
  }
  return out;
}

function withSessionModel(map, path, selection) {
  const sel = cleanSelection(selection, null);
  const out = { ...(map && typeof map === 'object' ? map : {}) };
  if (!path || !sel) return out;
  delete out[path]; // re-insert at the end = most recently used
  out[path] = sel;
  return pruneSessionModels(out, path);
}

function withoutSessionModel(map, path) {
  const out = { ...(map && typeof map === 'object' ? map : {}) };
  delete out[path];
  return out;
}

function resolveSessionModel(map, path, fallback) {
  const sel = map && path ? cleanSelection(map[path], null) : null;
  return sel || cleanSelection(fallback, null);
}

module.exports = { THINKING_LEVELS, MAX_ENTRIES, cleanSelection, normalizeSessionModels, withSessionModel, withoutSessionModel, resolveSessionModel };
