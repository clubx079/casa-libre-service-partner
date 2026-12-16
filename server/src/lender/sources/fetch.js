// Polite page fetcher for the discovery sources and the qualify stage:
// robots.txt is obeyed, every host is rate limited, every page is cached on disk
// (server/cache/<namespace>/, git-ignored) so reruns never hit a site again.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { httpGet, UA } from '../../http.js';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const CACHE_ROOT = process.env.LENDER_CACHE_DIR || path.join(serverRoot, 'cache');

const DAY = 86400000;
const sha1 = (s) => crypto.createHash('sha1').update(String(s)).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- robots.txt ----------

/** Parse robots.txt into the rule list that applies to `*` (Allow/Disallow with * and $ wildcards). */
export function parseRobots(txt) {
  const groups = [];
  let cur = null;
  let lastWasAgent = false;
  for (const raw of String(txt || '').split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === 'user-agent') {
      if (!lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(val.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!cur) continue;
    if (key === 'allow' || key === 'disallow') cur.rules.push({ allow: key === 'allow', path: val });
  }
  // All groups addressed to "*" apply (some sites split them, e.g. Yoast blocks).
  return groups.filter((g) => g.agents.includes('*')).flatMap((g) => g.rules).filter((r) => r.path !== '' || r.allow);
}

function ruleRegex(p) {
  const anchored = p.endsWith('$');
  const body = (anchored ? p.slice(0, -1) : p).split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp('^' + body + (anchored ? '$' : ''));
}

/** Longest matching rule wins; Allow wins ties. Empty Disallow = allow all. */
export function robotsAllows(rules, pathAndQuery) {
  let best = null;
  for (const r of rules || []) {
    if (!r.path) continue;
    if (!ruleRegex(r.path).test(pathAndQuery)) continue;
    if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
  }
  return !best || best.allow;
}

// ---------- fetcher ----------

/**
 * createFetcher({ namespace, minIntervalMs, ttlDays, log, respectRobots })
 * -> { get(url, { ttlDays }) -> { url, html, status, fromCache } | null, stats }
 * Returns null (never throws) when the page is disallowed, missing or unreachable.
 */
export function createFetcher({ namespace = 'lender-src', minIntervalMs = 1500, ttlDays = 14, log, respectRobots = true, timeoutMs = 25000 } = {}) {
  const dir = path.join(CACHE_ROOT, namespace);
  const hostNext = new Map(); // host -> earliest time of next request
  const hostChain = new Map(); // host -> promise chain (serialize per host)
  const robotsByHost = new Map();
  const stats = { network: 0, cached: 0, blockedByRobots: 0, failed: 0 };

  const fileFor = (url) => { const h = sha1(url); return path.join(dir, h.slice(0, 2), h + '.json'); };

  function readCache(url, maxAgeDays) {
    try {
      const v = JSON.parse(fs.readFileSync(fileFor(url), 'utf8'));
      const age = Date.now() - (v.savedAt || 0);
      // Failures are cached for a short time only: "not found" for 3 days, server/network errors for 1 hour.
      const transient = v.status === 429 || v.status >= 500;
      const limit = v.status && v.status >= 400 ? Math.min(maxAgeDays, transient ? 1 / 24 : 3) : maxAgeDays;
      if (age > limit * DAY) return null;
      return v;
    } catch { return null; }
  }
  function writeCache(url, v) {
    try {
      const f = fileFor(url);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify({ ...v, savedAt: Date.now() }));
    } catch (e) { log?.(`cache write failed: ${e.message}`); }
  }

  // Run fn for a host, one request at a time, spaced by minIntervalMs.
  function onHost(host, fn) {
    const prev = hostChain.get(host) || Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
      const wait = (hostNext.get(host) || 0) - Date.now();
      if (wait > 0) await sleep(wait);
      try { return await fn(); } finally { hostNext.set(host, Date.now() + minIntervalMs); }
    });
    hostChain.set(host, next);
    return next;
  }

  async function robotsFor(u) {
    const key = u.origin;
    if (robotsByHost.has(key)) return robotsByHost.get(key);
    const p = (async () => {
      const robotsUrl = key + '/robots.txt';
      const cached = readCache(robotsUrl, 7);
      if (cached) return parseRobots(cached.html || '');
      const res = await onHost(u.host, () => rawGet(robotsUrl)).catch(() => null);
      writeCache(robotsUrl, { url: robotsUrl, html: res?.html || '', status: res?.status || 0 });
      return parseRobots(res?.html || '');
    })();
    robotsByHost.set(key, p);
    return p;
  }

  async function rawGet(url) {
    stats.network++;
    try {
      const r = await httpGet(url, { timeoutMs });
      return { url: r.url, html: r.html, status: 200 };
    } catch (e) {
      const status = Number((e.message.match(/HTTP (\d{3})/) || [])[1]) || 0;
      return { url, html: '', status: status || 599, error: e.message };
    }
  }

  // trim(html) -> html: keep only the useful part of very large pages in the cache.
  // cacheOnly: answer from the cache or return null (never touches the network).
  async function get(url, { ttlDays: ttl = ttlDays, trim = null, cacheOnly = false } = {}) {
    let u;
    try { u = new URL(url); } catch { return null; }
    const cached = readCache(url, ttl);
    if (cached) { stats.cached++; return cached.status >= 400 ? null : { url: cached.url, html: cached.html, status: cached.status, fromCache: true }; }
    if (cacheOnly) return null;
    if (respectRobots) {
      const rules = await robotsFor(u);
      if (!robotsAllows(rules, u.pathname + u.search)) { stats.blockedByRobots++; log?.(`robots.txt disallows ${url}`); return null; }
    }
    let res = await onHost(u.host, () => rawGet(url));
    if (res.status === 429 || res.status === 503) {
      log?.(`${u.host} answered ${res.status}, backing off 30s`);
      hostNext.set(u.host, Date.now() + 30000);
      res = await onHost(u.host, () => rawGet(url));
    }
    if (trim && res.html) { try { res = { ...res, html: trim(res.html) }; } catch { /* keep the page as is */ } }
    writeCache(url, res);
    if (res.status >= 400) { stats.failed++; return null; }
    return { url: res.url, html: res.html, status: res.status, fromCache: false };
  }

  // keepPages: the directory loaders also keep what they read in the database (pageMemo.js).
  return { get, stats, userAgent: UA, keepPages: true };
}

// ---------- JSON cache (LLM answers, website resolution) ----------

export function jsonCacheGet(namespace, key, maxAgeDays = 90) {
  try {
    const h = sha1(key);
    const v = JSON.parse(fs.readFileSync(path.join(CACHE_ROOT, namespace, h.slice(0, 2), h + '.json'), 'utf8'));
    if (maxAgeDays != null && Date.now() - (v.savedAt || 0) > maxAgeDays * DAY) return undefined;
    return v.value;
  } catch { return undefined; }
}

export function jsonCacheSet(namespace, key, value) {
  try {
    const h = sha1(key);
    const f = path.join(CACHE_ROOT, namespace, h.slice(0, 2), h + '.json');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ key, value, savedAt: Date.now() }));
  } catch { /* cache is best effort */ }
}
