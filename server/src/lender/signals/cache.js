// Disk cache + polite per-host rate limits for the signals stage (builder B).
// Files: server/cache/signals/<namespace>/<xx>/<sha1>.json  (server/cache is git-ignored).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { UA } from '../../http.js';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const CACHE_ROOT = process.env.LENDER_CACHE_DIR || path.join(serverRoot, 'cache');
export const SIGNALS_CACHE = path.join(CACHE_ROOT, 'signals');

const DAY = 86400000;
const sha1 = (s) => crypto.createHash('sha1').update(String(s)).digest('hex');

// Tests (and offline runs) can switch the network off: every fetch then returns status 0.
export const net = { offline: process.env.LENDER_OFFLINE === '1' };

function ensureIgnored() {
  try {
    fs.mkdirSync(CACHE_ROOT, { recursive: true });
    const gi = path.join(CACHE_ROOT, '.gitignore');
    if (!fs.existsSync(gi)) fs.writeFileSync(gi, '*\n');
  } catch { /* best effort */ }
}

function fileFor(ns, key) {
  const h = sha1(key);
  return path.join(SIGNALS_CACHE, ns, h.slice(0, 2), h + '.json');
}

export function cacheGet(ns, key, maxAgeDays = 30) {
  try {
    const v = JSON.parse(fs.readFileSync(fileFor(ns, key), 'utf8'));
    if (maxAgeDays != null && Date.now() - (v.savedAt || 0) > maxAgeDays * DAY) return undefined;
    return v.value;
  } catch {
    return undefined;
  }
}

export function cacheSet(ns, key, value) {
  try {
    ensureIgnored();
    const f = fileFor(ns, key);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ key, savedAt: Date.now(), value }));
  } catch { /* best effort */ }
  return value;
}

/** Memoize an async producer on disk. `shouldCache(value)` decides if a result is kept. */
export async function cached(ns, key, maxAgeDays, producer, shouldCache = () => true) {
  const hit = cacheGet(ns, key, maxAgeDays);
  if (hit !== undefined) return hit;
  const value = await producer();
  if (shouldCache(value)) cacheSet(ns, key, value);
  return value;
}

// ---------- rate limits ----------

const nextSlot = new Map();

/** Wait so requests to one key (host / service) start at least `gapMs` apart. */
export async function politeWait(key, gapMs = 1000) {
  const now = Date.now();
  const at = Math.max(now, nextSlot.get(key) || 0);
  nextSlot.set(key, at + gapMs);
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- HTTP ----------

const MAX_BYTES = 4_000_000;

/**
 * GET through the disk cache. Never throws.
 * Returns { status, url, body, contentType, error, cached } (status 0 = network error).
 * Successful and 404/410 answers are cached; 5xx/429/network errors are not.
 */
export async function fetchText(url, { ns = 'http', maxAgeDays = 7, gapMs = 1200, timeoutMs = 15000, headers = {} } = {}) {
  const hit = cacheGet(ns, url, maxAgeDays);
  if (hit !== undefined) return { ...hit, cached: true };
  if (net.offline) return { status: 0, url, body: '', contentType: '', error: 'offline', cached: false };
  let host = url;
  try { host = new URL(url).hostname; } catch { /* keep */ }
  await politeWait(host, gapMs);
  let out;
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,application/xml,*/*;q=0.8', 'accept-language': 'en-US,en;q=0.9', ...headers },
    });
    const chunks = [];
    let size = 0;
    const reader = res.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      chunks.push(value);
      if (size > MAX_BYTES) { reader.cancel().catch(() => {}); break; }
    }
    let buf = Buffer.concat(chunks);
    if (buf[0] === 0x1f && buf[1] === 0x8b) { try { buf = zlib.gunzipSync(buf); } catch { /* not gzip after all */ } }
    // ms = time to download the page (redirects included); kept in the cache with the page.
    out = { status: res.status, url: res.url || url, body: buf.toString('utf8'), contentType: res.headers.get('content-type') || '', error: null, ms: Date.now() - t0 };
  } catch (e) {
    out = { status: 0, url, body: '', contentType: '', error: String(e.cause?.code || e.name || e.message).slice(0, 120) };
  }
  if ((out.status >= 200 && out.status < 400) || out.status === 404 || out.status === 410) cacheSet(ns, url, out);
  return { ...out, cached: false };
}

/** JSON GET through the cache; returns parsed JSON or null. */
export async function fetchJson(url, opts = {}) {
  const r = await fetchText(url, { ...opts, headers: { accept: 'application/json, application/rdap+json', ...(opts.headers || {}) } });
  if (r.status < 200 || r.status >= 300) return null;
  try { return JSON.parse(r.body); } catch { return null; }
}
