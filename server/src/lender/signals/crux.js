// Chrome real-usage popularity: the CrUX (Chrome UX Report) rank bucket of a lender's site.
//
// Google publishes, every month, how popular each origin is among real Chrome users (page loads by users who
// opted in to usage statistics), as a magnitude bucket: top 1k, 5k, 10k, 50k, 100k, 500k, 1M, 5M, 10M, 50M.
// We read FREE public mirrors of that dataset; no Google API is called:
//  - Top 1M: github.com/zakird/crux-top-lists, data/global/<YYYYMM>.csv.gz (CSV "origin,rank", origin with
//    scheme, rank = bucket 1000..1000000). Downloaded once a month, ~9 MB, cached under server/cache/crux/.
//  - Below 1M: github.com/k0now/huntsight-data (branch `data`), shards/<xyz>.gz with xyz = first 3 hex chars
//    of sha256(site), site = host without a leading "www."; gzip text "#YYYYMM" then "site,bucket" lines with
//    bucket 5 / 10 / 50 = top 5M / 10M / 50M. One ~40 KB shard per lookup (cached 30 days); the shard is shared
//    by ~4,000 sites, so the lender's name is never sent anywhere.
// Not in either list = not in CrUX at all: the site has fewer real Chrome visitors than CrUX's public minimum.
// CrUX data: Google, CC BY 4.0.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { CACHE_ROOT, fetchText, net } from './cache.js';

export const CRUX_DIR = path.join(CACHE_ROOT, 'crux');
export const TOP_REPO = 'https://github.com/zakird/crux-top-lists';
export const SHARD_REPO = 'https://github.com/k0now/huntsight-data';
export const topListUrl = (yyyymm) => `https://raw.githubusercontent.com/zakird/crux-top-lists/main/data/global/${yyyymm}.csv.gz`;
export const shardUrl = (shard) => `https://raw.githubusercontent.com/k0now/huntsight-data/data/shards/${shard}.gz`;
export const BUCKETS = [1000, 5000, 10000, 50000, 100000, 500000, 1000000, 5000000, 10000000, 50000000];
const MONTH_MS = 30 * 86400000;

/** Pure: any URL / origin / host -> CrUX "site" key (lower-case host, no scheme, port, path or leading www.). */
export function cruxKey(v) {
  let s = String(v || '').trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[/?#]/)[0].replace(/:\d+$/, '').replace(/\.$/, '');
  s = s.replace(/^www\./, '');
  return /^[a-z0-9.-]+\.[a-z0-9-]{2,}$/.test(s) ? s : null;
}

/** Pure: a host's registrable root, approximately (last 2 labels; 3 for co.uk / com.py style suffixes). */
export function rootKey(key) {
  const p = String(key || '').split('.');
  if (p.length <= 2) return p.join('.');
  const n = p[p.length - 1].length === 2 && /^(co|com|org|net|gov|edu|ac|gob|nom)$/.test(p[p.length - 2]) ? 3 : 2;
  return p.slice(-n).join('.');
}

// Shared website platforms: their own popularity says nothing about a lender hosted on them (acme.wixsite.com).
export const SHARED_ROOTS = new Set(['wixsite.com', 'wix.com', 'squarespace.com', 'godaddysites.com', 'weebly.com', 'wordpress.com', 'blogspot.com',
  'google.com', 'sites.google.com', 'facebook.com', 'business.site', 'square.site', 'myshopify.com', 'webflow.io', 'carrd.co', 'linktr.ee',
  'github.io', 'netlify.app', 'vercel.app', 'herokuapp.com', 'site123.me', 'jimdosite.com', 'mystrikingly.com', 'yolasite.com', 'ueniweb.com']);

/** Pure: shard name for a key (first 3 hex chars of sha256). */
export const shardOf = (key) => crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 3);

/** Pure: "200611" / "#202611" -> "2026-11". */
const monthOf = (s) => { const m = String(s || '').match(/(20\d\d)(0[1-9]|1[0-2])/); return m ? `${m[1]}-${m[2]}` : null; };

/**
 * Pure: the top-1M CSV ("origin,rank") -> Map(key -> { bucket, origin }). When one site has several origins
 * (http/https, www/no-www) the most popular one is kept. map.roots: Map(root domain -> best SUBDOMAIN origin), so
 * a lender whose busy part is a borrower portal (app.kiavi.com) is found from its root domain.
 */
export function parseTopList(text) {
  const map = new Map();
  const roots = new Map();
  map.roots = roots;
  const s = String(text || '');
  let i = 0;
  while (i < s.length) {
    let j = s.indexOf('\n', i);
    if (j < 0) j = s.length;
    const line = s.slice(i, j).trim();
    i = j + 1;
    const c = line.lastIndexOf(',');
    if (c <= 0) continue;
    const bucket = Number(line.slice(c + 1));
    if (!Number.isFinite(bucket) || bucket <= 0) continue; // header "origin,rank"
    const origin = line.slice(0, c);
    const key = cruxKey(origin);
    if (!key) continue;
    const cur = map.get(key);
    if (!cur || bucket < cur.bucket) map.set(key, { bucket, origin });
    const root = rootKey(key);
    if (root !== key) { const r = roots.get(root); if (!r || bucket < r.bucket) roots.set(root, { bucket, origin }); }
  }
  return map;
}

/** Pure: a huntsight shard -> { month: 'YYYY-MM' | null, map: Map(key -> bucket) } (5/10/50 -> 5M/10M/50M). */
export function parseShard(text) {
  const map = new Map();
  let month = null;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line[0] === '#') { month = month || monthOf(line); continue; }
    const c = line.lastIndexOf(',');
    if (c <= 0) continue;
    const n = Number(line.slice(c + 1));
    const key = cruxKey(line.slice(0, c));
    if (!key || !Number.isFinite(n) || n <= 0) continue;
    const bucket = n < 1000 ? n * 1_000_000 : n; // shard ranks are in millions
    const cur = map.get(key);
    if (!cur || bucket < cur) map.set(key, bucket);
  }
  return { month, map };
}

/** Pure: 1000 -> "top 1,000"; 5000000 -> "top 5M". */
export function bucketLabel(b) {
  if (!b) return 'not in CrUX';
  if (b >= 1_000_000) return `top ${b / 1_000_000}M`;
  return `top ${Number(b).toLocaleString('en-US')}`;
}

// ---------- top 1M (downloaded monthly) ----------

let top = null; // { map, month, file, url }

function newestLocalTop() {
  try {
    const files = fs.readdirSync(CRUX_DIR).filter((f) => /^crux-top-\d{6}\.csv\.gz$/.test(f)).sort().reverse();
    if (!files[0]) return null;
    const file = path.join(CRUX_DIR, files[0]);
    return { file, yyyymm: files[0].slice(9, 15), mtime: fs.statSync(file).mtimeMs };
  } catch { return null; }
}

/** Newest published month: try last month, then the 3 before (the list for month M appears early in M+1). */
async function downloadTop(now = new Date()) {
  fs.mkdirSync(CRUX_DIR, { recursive: true });
  for (let back = 1; back <= 4; back++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
    const yyyymm = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const file = path.join(CRUX_DIR, `crux-top-${yyyymm}.csv.gz`);
    if (fs.existsSync(file)) { fs.utimesSync(file, new Date(), new Date()); return { file, yyyymm, mtime: Date.now() }; }
    const res = await fetch(topListUrl(yyyymm), { signal: AbortSignal.timeout(180000) }).catch(() => null);
    if (!res?.ok) continue;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf[0] !== 0x1f || buf[1] !== 0x8b) continue;
    fs.writeFileSync(file, buf);
    return { file, yyyymm, mtime: Date.now() };
  }
  return null;
}

/** Load the top-1M list (download when missing / older than 30 days). Returns { month, size, url } or null. */
export async function loadCruxTop({ now = new Date() } = {}) {
  if (top) return { month: top.month, size: top.map.size, url: top.url };
  let local = newestLocalTop();
  if ((!local || Date.now() - local.mtime > MONTH_MS) && !net.offline) local = (await downloadTop(now).catch(() => null)) || local;
  if (!local) return null;
  const map = parseTopList(zlib.gunzipSync(fs.readFileSync(local.file)).toString('utf8'));
  top = { map, month: monthOf(local.yyyymm), url: topListUrl(local.yyyymm) };
  return { month: top.month, size: map.size, url: top.url };
}

/** Test hook: set the top list directly. */
export function setCruxTopForTests(map, month = '2026-11', url = topListUrl('202611')) { top = map ? { map, month, url } : null; }

// ---------- below 1M (one shard per lookup) ----------

const shardMemo = new Map();
let shardFetcher = null;
/** Test hook: (shard) => text | null replaces the network/disk fetch. */
export function setShardFetcherForTests(fn) { shardFetcher = fn; shardMemo.clear(); }

async function loadShard(shard) {
  if (shardMemo.has(shard)) return shardMemo.get(shard);
  let text = null;
  if (shardFetcher) text = await shardFetcher(shard);
  else {
    // fetchText gunzips the shard and keeps it in the disk cache for 30 days (404s too).
    const r = await fetchText(shardUrl(shard), { ns: 'crux-shard', maxAgeDays: 30, gapMs: 300, timeoutMs: 30000 });
    if (r.status === 200) text = r.body;
    else if (r.status === 404) text = '';
  }
  const parsed = text == null ? null : parseShard(text);
  if (parsed) shardMemo.set(shard, parsed);
  return parsed;
}

/**
 * CrUX bucket for a lender. candidates: its root domain and the host its website actually loads from.
 * Returns { bucket, label, origin, key, month, list: 'top1m'|'huntsight'|null, inCrux: true|false|null,
 *           sourceUrl, error }. inCrux null = could not be checked (offline / download failed).
 */
export async function cruxBucket(candidates, { now = new Date() } = {}) {
  const keys = [...new Set((Array.isArray(candidates) ? candidates : [candidates]).map(cruxKey).filter((k) => k && !SHARED_ROOTS.has(k)))];
  const out = { bucket: null, label: bucketLabel(null), origin: null, key: keys[0] || null, month: null, list: null, inCrux: null, sourceUrl: null, error: null };
  if (!keys.length) return { ...out, error: 'no domain' };
  const meta = await loadCruxTop({ now }).catch(() => null);
  let best = null;
  if (meta) {
    out.month = meta.month;
    for (const k of keys) {
      const hit = top.map.get(k);
      if (hit && (!best || hit.bucket < best.bucket)) best = { bucket: hit.bucket, origin: hit.origin, key: k, list: 'top1m', month: meta.month, sourceUrl: meta.url };
    }
  }
  // A subdomain of the lender's own domain in the top 1M (borrower portal, app): counts, with that origin shown.
  if (meta && top.map.roots) {
    for (const k of keys) {
      if (SHARED_ROOTS.has(rootKey(k))) continue;
      const sub = top.map.roots.get(rootKey(k));
      if (sub && (!best || sub.bucket < best.bucket)) best = { bucket: sub.bucket, origin: sub.origin, key: cruxKey(sub.origin), list: 'top1m', month: meta.month, sourceUrl: meta.url, subdomain: true };
    }
  }
  if (best) return { ...out, ...best, label: bucketLabel(best.bucket), inCrux: true };
  let shardsRead = 0;
  for (const k of keys) {
    const shard = shardOf(k);
    const s = await loadShard(shard).catch(() => null);
    if (!s) continue;
    shardsRead += 1;
    out.month = out.month || s.month;
    const b = s.map.get(k);
    if (b && (!best || b < best.bucket)) best = { bucket: b, origin: `https://${k}`, key: k, list: 'huntsight', month: s.month || out.month, sourceUrl: shardUrl(shard) };
  }
  if (best) return { ...out, ...best, label: bucketLabel(best.bucket), inCrux: true };
  if (!meta || shardsRead < keys.length) return { ...out, error: net.offline ? 'offline' : 'CrUX lists not readable' };
  return { ...out, inCrux: false, sourceUrl: shardUrl(shardOf(keys[0])) };
}
