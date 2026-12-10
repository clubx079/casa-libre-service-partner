// Disk cache + per-host rate limit for every fetch the people/contacts stages make.
// Files live under server/cache/<namespace>/<sha1>.json so reruns never hit a site again.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { UA } from '../../http.js';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const CACHE_ROOT = process.env.LENDER_CACHE_DIR || path.join(serverRoot, 'cache');

const DAY = 86400000;
const hash = (s) => crypto.createHash('sha1').update(String(s)).digest('hex');

function fileFor(ns, key) {
  return path.join(CACHE_ROOT, ns, hash(key).slice(0, 2), hash(key) + '.json');
}

export function cacheGet(ns, key, maxAgeDays = 30) {
  try {
    const f = fileFor(ns, key);
    const v = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (maxAgeDays != null && Date.now() - (v.savedAt || 0) > maxAgeDays * DAY) return null;
    return v.value;
  } catch {
    return null;
  }
}

export function cacheSet(ns, key, value) {
  try {
    const f = fileFor(ns, key);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ key, savedAt: Date.now(), value }));
  } catch { /* cache is best effort */ }
  return value;
}

// ---------- rate limit ----------

const nextSlot = new Map(); // host -> timestamp when the next request may start

/** Wait until `host` may be hit again; requests to one host are spaced by `minIntervalMs`. */
export async function rateLimit(host, minIntervalMs = 1000) {
  const now = Date.now();
  const at = Math.max(now, nextSlot.get(host) || 0);
  nextSlot.set(host, at + minIntervalMs);
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

// Hosts that refused us this run (403/429/challenge): don't keep knocking.
const refused = new Map();

const CHALLENGE = /<title>\s*(just a moment|attention required|access denied)|cf-challenge|challenges\.cloudflare\.com\/turnstile|captcha/i;

/**
 * GET a URL through the disk cache.
 * opts: { ns, maxAgeDays, minIntervalMs, headers, userAgent, timeoutMs, offline }
 * Returns { status, url, body, contentType, cached } — status 0 on network error.
 * 200/404/410 answers are cached; refusals (403/429/challenge pages) are not, and mark the host refused.
 */
export async function cachedFetch(url, opts = {}) {
  const ns = opts.ns || 'pages';
  const hit = cacheGet(ns, url, opts.maxAgeDays ?? 30);
  if (hit) return { ...hit, cached: true };
  if (opts.offline || process.env.LENDER_OFFLINE === '1') return { status: 0, url, body: '', error: 'offline', cached: false };
  let host;
  try { host = new URL(url).hostname; } catch { return { status: 0, url, body: '', error: 'bad url' }; }
  if ((refused.get(host) || 0) > Date.now()) return { status: 0, url, body: '', error: 'host refused earlier this run' };
  await rateLimit(host, opts.minIntervalMs ?? 1000);
  let res;
  try {
    res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(opts.timeoutMs || 15000),
      headers: {
        'user-agent': opts.userAgent || UA,
        accept: opts.accept || 'text/html,application/xhtml+xml,application/xml,application/json;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
        ...(opts.headers || {}),
      },
    });
  } catch (e) {
    return { status: 0, url, body: '', error: e.cause?.code || e.name || 'network error' };
  }
  const contentType = res.headers.get('content-type') || '';
  let body = '';
  if (!/image|video|audio|font|octet-stream|zip|pdf/i.test(contentType)) {
    const buf = Buffer.from(await res.arrayBuffer().catch(() => new ArrayBuffer(0)));
    body = buf.subarray(0, 3_000_000).toString('utf8');
  }
  const out = { status: res.status, url: res.url || url, body, contentType };
  const challenged = res.status === 403 || res.status === 429 || (res.status === 503 && CHALLENGE.test(body.slice(0, 5000)));
  if (challenged) {
    refused.set(host, Date.now() + 10 * 60000);
    return { ...out, error: 'refused', cached: false };
  }
  if (res.status === 200 || res.status === 404 || res.status === 410) cacheSet(ns, url, out);
  return { ...out, cached: false };
}

/** Cached JSON GET; returns parsed JSON or null. */
export async function cachedJson(url, opts = {}) {
  const r = await cachedFetch(url, { accept: 'application/json', ...opts });
  if (r.status !== 200) return null;
  try { return JSON.parse(r.body); } catch { return null; }
}

/** Memoize an async function result on disk (search results, LLM answers). */
export async function memo(ns, key, fn, maxAgeDays = 30) {
  const hit = cacheGet(ns, key, maxAgeDays);
  if (hit != null) return hit;
  const v = await fn();
  if (v != null) cacheSet(ns, key, v);
  return v;
}
