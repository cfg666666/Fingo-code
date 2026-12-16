// Local forwarding proxy for Cloudflare Workers AI.
//
// Why: Pi sends user messages with array content ([{type:"text",text}]).
// Most Workers AI models accept that, but @cf/qwen/qwen2.5-coder-32b-instruct
// rejects any array content with HTTP 400 ("'string' not in 'array'",
// code 5006) and only accepts plain string content — verified 2026-12-16
// against all six preset models, including tool-call history replay.
// Pi has no compat flag to force string user content, so for that model
// (only) we rewrite array content to a joined string on the way through.
// Every other model is forwarded byte-for-byte.
//
// Resilience: the upstream connection is occasionally reset before any
// response arrives (seen in the wild as `502: Fingo Code proxy: read
// ECONNRESET`). The request payload is fully buffered here, so a reset
// that happens before response headers can be retried transparently —
// the worst case is a duplicated generation, never a duplicated side
// effect. Once response bytes have started flowing to Pi we cannot
// retry; a mid-stream reset then destroys the client response so Pi
// sees a truncated stream instead of JSON error text spliced into SSE.
const http = require('http');
const https = require('https');

const STRING_CONTENT_MODELS = new Set(['@cf/qwen/qwen2.5-coder-32b-instruct']);

// Connection-level failures worth retrying when nothing was sent back yet.
const TRANSIENT_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']);
const DEFAULT_RETRY_DELAYS_MS = [300, 900]; // 2 retries => 3 attempts total
const UPSTREAM_TIMEOUT_MS = 180000; // socket inactivity, not total time

function isTransientError(e) {
  if (!e) return false;
  if (TRANSIENT_CODES.has(e.code)) return true;
  return /socket hang up|read ECONNRESET|write EPIPE/i.test(String(e.message || e));
}

function transformBody(body) {
  if (!body || !STRING_CONTENT_MODELS.has(body.model) || !Array.isArray(body.messages)) return body;
  for (const m of body.messages) {
    if (Array.isArray(m.content)) {
      // Text-only model: keep text parts, drop image parts it cannot read.
      m.content = m.content
        .filter(p => p && (p.type === 'text' || typeof p === 'string'))
        .map(p => (typeof p === 'string' ? p : String(p.text || '')))
        .join('\n');
    }
  }
  return body;
}

// getTarget() returns the real base URL, e.g.
// https://api.cloudflare.com/client/v4/accounts/<id>/ai/v1
// Pi is pointed at http://127.0.0.1:<port>/v1 instead.
// options.retryDelaysMs overrides the backoff schedule (tests use [0, 0]).
function createCfProxy(getTarget, options) {
  const retryDelays = (options && options.retryDelaysMs) || DEFAULT_RETRY_DELAYS_MS;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', d => chunks.push(d));
    req.on('error', () => { try { res.destroy(); } catch {} });
    req.on('end', () => {
      let payload = Buffer.concat(chunks);
      if (req.method === 'POST' && payload.length) {
        try { payload = Buffer.from(JSON.stringify(transformBody(JSON.parse(payload.toString('utf8'))))); } catch {}
      }
      let target;
      try { target = new URL(getTarget()); } catch { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end('{"error":{"message":"bad upstream base URL"}}'); return; }
      // Pi appends /chat/completions to the /v1 base we gave it; the real
      // base already ends in /v1, so strip our synthetic /v1 prefix.
      const suffix = (req.url || '').replace(/^\/v1(?=\/|$)/, '');
      const upstreamPath = target.pathname.replace(/\/$/, '') + suffix;
      const lib = target.protocol === 'http:' ? http : https;
      const headers = { 'Content-Type': req.headers['content-type'] || 'application/json', 'Content-Length': payload.length };
      if (req.headers.authorization) headers.Authorization = req.headers.authorization;
      if (req.headers.accept) headers.Accept = req.headers.accept;

      let attempt = 0;
      let clientGone = false;
      res.on('close', () => { clientGone = true; });

      const tryOnce = () => {
        if (clientGone || res.destroyed) return;
        let responded = false; // upstream headers received => no more retries
        const up = lib.request({ hostname: target.hostname, port: target.port || undefined, path: upstreamPath, method: req.method, headers }, upRes => {
          responded = true;
          const outHeaders = { ...upRes.headers };
          delete outHeaders['content-length']; // body may be re-serialized; stream as-is
          res.writeHead(upRes.statusCode || 502, outHeaders);
          upRes.on('error', () => { try { res.destroy(); } catch {} });
          upRes.on('aborted', () => { try { res.destroy(); } catch {} });
          res.on('close', () => { try { upRes.destroy(); } catch {} });
          upRes.pipe(res);
        });
        up.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
          const e = new Error('upstream timeout'); e.code = 'ETIMEDOUT';
          up.destroy(e);
        });
        up.on('error', e => {
          if (responded) { try { res.destroy(); } catch {} return; }
          if (!clientGone && isTransientError(e) && attempt < retryDelays.length) {
            const delay = retryDelays[attempt++];
            setTimeout(tryOnce, delay);
            return;
          }
          if (clientGone || res.destroyed) return;
          const detail = String((e && e.message) || e);
          const message = isTransientError(e)
            ? '网络连接被重置，已自动重试 ' + attempt + ' 次仍失败，请再发一次（' + detail + '）'
            : 'Fingo Code proxy: ' + detail;
          if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message, code: (e && e.code) || 'proxy_error' } }));
        });
        up.end(payload);
      };
      tryOnce();
    });
  });
  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    }),
  };
}

module.exports = { createCfProxy, transformBody, isTransientError, STRING_CONTENT_MODELS };
