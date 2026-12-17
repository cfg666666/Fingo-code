'use strict';
// Multiple API profiles. Config shape:
//   profiles: [{ id, name, baseUrl, apiKey, model }]
//   activeProfileId: id of the profile in use
// Top-level baseUrl/apiKey/model are kept in sync with the active profile
// so older code (and older app versions reading the same config) keep working.
let seq = 0;
function newProfileId() {
  seq += 1;
  return 'p' + Date.now().toString(36) + seq.toString(36) + Math.random().toString(36).slice(2, 7);
}
function cleanProfile(p, i) {
  p = p && typeof p === 'object' ? p : {};
  return {
    id: typeof p.id === 'string' && p.id ? p.id : newProfileId(),
    name: String(p.name || '').trim() || ('接口 ' + (i + 1)),
    baseUrl: String(p.baseUrl || '').trim(),
    apiKey: String(p.apiKey || '').trim(),
    model: String(p.model || '').trim(),
  };
}
// Normalize any config (legacy single-API or new multi-profile) in place-ish:
// returns a new object with valid profiles + synced top-level fields.
// `patch` (optional) is what cfg:save received: a bare { model } patch with
// no profiles means "change the active profile's model" (model picker).
function normalizeProfiles(cfg, patch) {
  const c = { ...(cfg || {}) };
  let profiles = Array.isArray(c.profiles) ? c.profiles.map(cleanProfile) : [];
  // Dedupe ids (hand-edited configs).
  const seen = new Set();
  for (const p of profiles) { if (seen.has(p.id)) p.id = newProfileId(); seen.add(p.id); }
  if (!profiles.length) {
    // Legacy migration: the old single baseUrl/apiKey/model becomes profile 1.
    profiles = [cleanProfile({ name: '默认接口', baseUrl: c.baseUrl, apiKey: c.apiKey, model: c.model }, 0)];
  }
  let active = profiles.find(p => p.id === c.activeProfileId) || profiles[0];
  if (patch && !Array.isArray(patch.profiles) && typeof patch.model === 'string' && patch.model.trim()) {
    active = { ...active, model: patch.model.trim() };
    profiles = profiles.map(p => (p.id === active.id ? active : p));
  }
  c.profiles = profiles;
  c.activeProfileId = active.id;
  c.baseUrl = active.baseUrl;
  c.apiKey = active.apiKey;
  c.model = active.model;
  return c;
}
module.exports = { newProfileId, cleanProfile, normalizeProfiles };
