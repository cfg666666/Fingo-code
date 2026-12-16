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
const http = require('http');
const https = require('https');

const STRING_CONTENT_MODELS = new Set(['@cf/qwen/qwen2.5-coder-32b-instruct']);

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
function createCfProxy(getTarget) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', d => chunks.push(d));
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
      const up = lib.request({ hostname: target.hostname, port: target.port || undefined, path: upstreamPath, method: req.method, headers }, upRes => {
        const outHeaders = { ...upRes.headers };
        delete outHeaders['content-length']; // body may be re-serialized; stream as-is
        res.writeHead(upRes.statusCode || 502, outHeaders);
        upRes.pipe(res);
      });
      up.on('error', e => {
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Fingo Code proxy: ' + String(e && e.message || e) } }));
      });
      up.end(payload);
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

module.exports = { createCfProxy, transformBody, STRING_CONTENT_MODELS };
