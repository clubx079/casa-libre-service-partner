// Common Crawl web graph: domain-level link-popularity rank for ANY crawled domain (not only a top 1M).
//
// Source (free, public, no key): https://commoncrawl.org/web-graphs
//   data.commoncrawl.org/projects/hyperlinkgraph/<release>/domain/<release>-domain-ranks.txt.gz
//   One line per registered domain, sorted by harmonic centrality:
//   #harmonicc_pos  #harmonicc_val  #pr_pos  #pr_val  #host_rev  #n_hosts
//   The cc-main-2026-sep-oct-nov release ranks 145.6M domains (file 2.68 GB gzip), built from the
//   Sep + Oct + Nov 2026 crawls, so it reflects the last ~3 months of the web.
//
// What the rank means: how central the domain is in the web's link graph (harmonic centrality = how
// close every other domain is to it by links). It is NOT a visit count. Busier sites get linked and
// crawled more, so it is a fine-grained, comparable popularity proxy that also covers the small sites
// outside Tranco's top 1M.
//
// Local index (built once by buildRankIndex, ~1.6 GB under server/cache/commoncrawl/<release>/ranks/):
//   4096 gzip buckets keyed by a hash of the domain, lines "domain\thcPos\thcVal\tprPos\tnHosts".
//   A lookup reads one ~400 KB bucket. Without the index every lookup returns undefined (no network).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { CACHE_ROOT } from './cache.js';

export const CC_DIR = path.join(CACHE_ROOT, 'commoncrawl');
export const CC_RELEASE = process.env.CC_GRAPH_RELEASE || 'cc-main-2026-sep-oct-nov';
export const BUCKETS = 4096;
// Harmonic centrality below this = not reachable from the main web graph (only isolated pages link to it).
// In cc-main-2026-sep-oct-nov the values fall from ~7e6 straight to ~2 near position 129M.
export const LINKED_MIN = 1000;
export const rankFileUrl = (release = CC_RELEASE) => `https://data.commoncrawl.org/projects/hyperlinkgraph/${release}/domain/${release}-domain-ranks.txt.gz`;
export const releasePage = (release = CC_RELEASE) => `https://data.commoncrawl.org/projects/hyperlinkgraph/${release}/index.html`;

/** FNV-1a 32-bit hash -> bucket number. */
export function bucketOf(domain) {
  let h = 0x811c9dc5;
  const s = String(domain);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h % BUCKETS;
}

/** 'com.kiavi' -> 'kiavi.com' */
export const unreverse = (rev) => String(rev).split('.').reverse().join('.');

/** Pure: one line of the ranks file -> record (null for header / junk). */
export function parseRankLine(line) {
  if (!line || line[0] === '#') return null;
  const p = line.split('\t');
  if (p.length < 5) return null;
  const hcPos = Number(p[0]); const prPos = Number(p[2]);
  if (!Number.isFinite(hcPos) || !Number.isFinite(prPos)) return null;
  return { hcPos, hcVal: Number(p[1]), prPos, prVal: Number(p[3]), domain: unreverse(p[4].trim()), nHosts: p[5] ? Number(p[5]) : null };
}

const relDir = (release) => path.join(CC_DIR, release);
const metaFile = (release) => path.join(relDir(release), 'meta.json');
const bucketFile = (release, b) => path.join(relDir(release), 'ranks', `${String(b).padStart(4, '0')}.tsv.gz`);

/**
 * Build the local lookup index from the ranks file (local .gz path, or streamed from data.commoncrawl.org).
 * One pass, ~145M lines. Writes plain buckets to ranks-tmp/, gzips them into ranks/, then meta.json.
 */
export async function buildRankIndex({ release = CC_RELEASE, source, onProgress = () => {} } = {}) {
  const dir = relDir(release);
  const tmp = path.join(dir, 'ranks-tmp');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  let input;
  if (source && fs.existsSync(source)) input = fs.createReadStream(source, { highWaterMark: 1 << 20 });
  else {
    const res = await fetch(source || rankFileUrl(release));
    if (!res.ok) throw new Error(`ranks download HTTP ${res.status}`);
    input = Readable.fromWeb(res.body);
  }
  const gunzip = zlib.createGunzip({ chunkSize: 1 << 20 });
  input.pipe(gunzip);
  const bufs = Array.from({ length: BUCKETS }, () => []);
  const sizes = new Array(BUCKETS).fill(0);
  const flush = (b) => { if (!bufs[b].length) return; fs.appendFileSync(path.join(tmp, `${b}.tsv`), bufs[b].join('')); bufs[b] = []; sizes[b] = 0; };
  let rest = ''; let lines = 0; let zeroFrom = null; let lastPos = 0;
  // Many domains share one harmonic-centrality value (e.g. ~7M domains linked only from the same pages);
  // their order in the file is arbitrary, so the rank kept is the FIRST position of that value (1,2,2,4).
  let prevVal = null; let tieRank = 0; let unlinkedFrom = null;
  const take = (line) => {
    const r = parseRankLine(line);
    if (!r) return;
    lines++; lastPos = r.hcPos;
    if (r.hcVal !== prevVal) { prevVal = r.hcVal; tieRank = r.hcPos; }
    if (zeroFrom == null && r.hcVal === 0) zeroFrom = r.hcPos;
    if (unlinkedFrom == null && r.hcVal < LINKED_MIN) unlinkedFrom = r.hcPos;
    const b = bucketOf(r.domain);
    const row = `${r.domain}\t${tieRank}\t${r.hcPos}\t${r.hcVal}\t${r.prPos}\t${r.nHosts ?? ''}\n`;
    bufs[b].push(row); sizes[b] += row.length;
    if (sizes[b] > 65536) flush(b);
    if (lines % 5_000_000 === 0) onProgress(`${(lines / 1e6).toFixed(0)}M lines`);
  };
  for await (const chunk of gunzip) {
    const s = rest + chunk.toString('utf8');
    let i = 0; let j;
    while ((j = s.indexOf('\n', i)) >= 0) { take(s.slice(i, j)); i = j + 1; }
    rest = s.slice(i);
  }
  if (rest) take(rest);
  for (let b = 0; b < BUCKETS; b++) flush(b);
  onProgress(`${lines} lines read, compressing buckets`);
  const out = path.join(dir, 'ranks');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  for (let b = 0; b < BUCKETS; b++) {
    const f = path.join(tmp, `${b}.tsv`);
    const data = fs.existsSync(f) ? fs.readFileSync(f) : Buffer.alloc(0);
    fs.writeFileSync(bucketFile(release, b), zlib.gzipSync(data, { level: 6 }));
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  const meta = { release, total: lines, lastPos, zeroFrom, unlinkedFrom, format: 2, builtAt: new Date().toISOString(), source: rankFileUrl(release) };
  fs.writeFileSync(metaFile(release), JSON.stringify(meta, null, 2));
  metaCache.delete(release);
  return meta;
}

// ---------- lookup ----------

const metaCache = new Map();
const bucketCache = new Map(); // `${release}|${b}` -> text (small LRU)
let testIndex = null;

/** Test hook: setRankIndexForTests({ meta, rows: [{domain,tieRank?,hcPos,hcVal,prPos,nHosts}] }) ; null to clear. */
export function setRankIndexForTests(idx) { testIndex = idx; }

export function rankMeta(release = CC_RELEASE) {
  if (testIndex) return testIndex.meta;
  if (metaCache.has(release)) return metaCache.get(release);
  let m = null;
  try { m = JSON.parse(fs.readFileSync(metaFile(release), 'utf8')); } catch { m = null; }
  if (m) metaCache.set(release, m);
  return m;
}

function bucketText(release, b) {
  const k = `${release}|${b}`;
  if (bucketCache.has(k)) { const v = bucketCache.get(k); bucketCache.delete(k); bucketCache.set(k, v); return v; }
  const text = zlib.gunzipSync(fs.readFileSync(bucketFile(release, b))).toString('utf8');
  bucketCache.set(k, text);
  if (bucketCache.size > 24) bucketCache.delete(bucketCache.keys().next().value);
  return text;
}

/** Pure: "top x%" style percentile (share of ranked domains this one beats). */
export function percentileOf(pos, total) {
  if (!pos || !total) return null;
  return Math.round(Math.max(0, Math.min(100, 100 * (1 - (pos - 1) / total))) * 1000) / 1000;
}

/**
 * Rank of a registered domain in the Common Crawl web graph.
 * Returns undefined = index not built; null = domain not in the graph (no crawled page links to it
 * and it was not crawled in the 3 months); else
 * { release, hcRank, hcPos, hcValue, prRank, hosts, total, percentile, linked, url }.
 */
export function ccDomainRank(domain, { release = CC_RELEASE } = {}) {
  const d = String(domain || '').toLowerCase().replace(/^www\./, '');
  if (!d) return null;
  const meta = rankMeta(release);
  if (!meta) return undefined;
  let row = null;
  if (testIndex) {
    const r = testIndex.rows.find((x) => x.domain === d);
    row = r ? [r.domain, r.tieRank ?? r.hcPos, r.hcPos, r.hcVal, r.prPos, r.nHosts] : null;
  } else {
    let text;
    try { text = bucketText(release, bucketOf(d)); } catch { return undefined; }
    const at = text.startsWith(d + '\t') ? 0 : text.indexOf('\n' + d + '\t');
    if (at < 0) return null;
    const start = at === 0 ? 0 : at + 1;
    const end = text.indexOf('\n', start);
    row = text.slice(start, end < 0 ? undefined : end).split('\t');
  }
  if (!row) return null;
  if (row.length < 6) row = [row[0], row[1], ...row.slice(1)]; // format-1 index had no tie rank
  const hcRank = Number(row[1]); const hcValue = Number(row[3]);
  return {
    release: meta.release,
    hcRank,                          // tie-aware rank: first position of this centrality value
    hcPos: Number(row[2]),           // raw position in the ranks file
    hcValue,
    prRank: Number(row[4]) || null,  // PageRank position, for reference
    hosts: row[5] === '' || row[5] == null ? null : Number(row[5]),
    total: meta.total,
    percentile: percentileOf(hcRank, meta.total),
    linked: hcValue >= LINKED_MIN,   // false = only isolated pages link to it (not reachable from the main web)
    url: releasePage(meta.release),
  };
}
