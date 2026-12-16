// Session-file validation mirroring Pi's own rule (session-manager.js):
// a non-empty .jsonl is a valid pi session only when its first parseable
// entry is the session header ({type:"session", id:<string>}). Anything
// else — a header torn by a crash mid-write, a file with only malformed
// lines, a first entry that is a message — makes Pi throw
// "Session file is not a valid pi session" on switch/resume.
//
// Fingo Code uses this to (a) keep corrupt files out of the session list,
// (b) never hand Pi a corrupt --session on startup, and (c) recover a
// switch to a corrupt file by starting a fresh session instead of
// surfacing Pi's raw error.
const fs = require('fs');
const path = require('path');

// Pi bounds header discovery to 1 MiB; a header beyond that is not a
// session we can trust either.
const MAX_HEADER_SCAN_BYTES = 1024 * 1024;

function isValidSessionContent(content) {
  for (const line of String(content || '').split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; } // malformed lines are skipped, like Pi
    return !!entry && entry.type === 'session' && typeof entry.id === 'string' && entry.id.length > 0;
  }
  return false;
}

function isValidSessionFile(filePath) {
  let fd;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return false;
    fd = fs.openSync(filePath, 'r');
    const len = Math.min(st.size, MAX_HEADER_SCAN_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    return isValidSessionContent(buf.toString('utf8'));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

// Move a corrupt session aside (never delete user data): renaming to
// "<name>.corrupt-<timestamp>" drops it out of the *.jsonl list while
// keeping the bytes recoverable by hand. Returns the new path or null.
function quarantineSessionFile(filePath, now) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const stamp = new Date(now || Date.now()).toISOString().replace(/[:.]/g, '-');
    let dest = filePath + '.corrupt-' + stamp;
    for (let i = 1; fs.existsSync(dest); i++) dest = filePath + '.corrupt-' + stamp + '-' + i;
    fs.renameSync(filePath, dest);
    return dest;
  } catch {
    return null;
  }
}

// Only paths directly inside the sessions dir may be switched to /
// quarantined; anything else is treated as invalid rather than trusted.
function isPathInDir(filePath, dir) {
  if (!filePath || !dir) return false;
  return path.dirname(path.resolve(filePath)) === path.resolve(dir);
}

// Windows paths are case-insensitive and may mix separators; session
// paths round-trip through Pi/config/UI, so compare normalized.
function samePath(a, b, platform) {
  if (!a || !b) return false;
  const plat = platform || process.platform;
  const resolve = plat === 'win32' ? path.win32.resolve : path.resolve;
  let x = resolve(String(a)), y = resolve(String(b));
  if (plat === 'win32') { x = x.toLowerCase(); y = y.toLowerCase(); }
  return x === y;
}

// Decide what deleting `target` must do. Deleting the session Pi is
// currently appending to is the dangerous case: Pi keeps it in memory
// and the next message would recreate the file with message entries but
// no header — a corrupt session. So a current-session delete must move
// Pi to a new session BEFORE unlinking, and lastSession must be cleared
// so nothing tries to resume/load the deleted file. When Pi's current
// file is unknown (get_state failed) but target is lastSession, assume
// it is current — lastSession tracks the live session.
function planSessionDelete({ target, lastSession, currentSession }) {
  const wasLast = samePath(target, lastSession);
  const wasCurrent = samePath(target, currentSession) || (!currentSession && wasLast);
  return { wasLast, wasCurrent, clearLast: wasLast || wasCurrent, needsNewSession: wasCurrent };
}

module.exports = { isValidSessionContent, isValidSessionFile, quarantineSessionFile, isPathInDir, samePath, planSessionDelete, MAX_HEADER_SCAN_BYTES };
