#!/usr/bin/env node
// Minimal public receiver for Grok bot reports. It exposes ONE route and nothing else of the leadgen app:
//   POST /api/lender/grok-report   (Authorization: Bearer <one-time batch token>)
//   GET  /health
// Everything else -> 404. Reports are checked by receiveGrokReport (token hash, timingSafeEqual, one use).
// Put a tunnel in front of it (e.g. a Cloudflare quick tunnel to http://127.0.0.1:3099) and set
// LEADGEN_PUBLIC_URL in server/.env to the tunnel's https address before starting a run with --grok webhook.
// Usage: node scripts/lender/grok-receiver.js [--port 3099]
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
process.chdir(serverRoot);
const portArg = process.argv.indexOf('--port');
const PORT = Number(portArg > -1 ? process.argv[portArg + 1] : process.env.GROK_RECEIVER_PORT) || 3099;
const MAX_BODY = 3 * 1024 * 1024;

const { receiveGrokReport } = await import('../../src/lender/grok.js');
const log = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);

const send = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

const server = http.createServer((req, res) => {
  const url = (req.url || '').split('?')[0];
  if (req.method === 'GET' && url === '/health') return send(res, 200, { ok: true });
  if (req.method !== 'POST' || url !== '/api/lender/grok-report') return send(res, 404, { error: 'not found' });
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!bearer) return send(res, 401, { error: 'missing token' });
  let size = 0; const chunks = [];
  req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { send(res, 413, { error: 'too large' }); req.destroy(); } else chunks.push(c); });
  req.on('end', async () => {
    if (res.writableEnded) return;
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(res, 400, { error: 'body must be JSON' }); }
    try {
      const out = await receiveGrokReport(body, bearer, { log });
      log(`report accepted: run ${String(body.runId || '').slice(0, 8)}…, ${Array.isArray(body.items) ? body.items.length : 0} items`);
      send(res, 200, out);
    } catch (e) {
      log(`report refused: ${String(e?.message || e).slice(0, 120)}`);
      send(res, e?.status || 500, { error: String(e?.message || e).slice(0, 200) });
    }
  });
});
server.listen(PORT, '127.0.0.1', () => log(`grok receiver on http://127.0.0.1:${PORT} (only POST /api/lender/grok-report)`));
