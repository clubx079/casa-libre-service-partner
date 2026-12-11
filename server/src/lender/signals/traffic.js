// Traffic tier + comparable popularity numbers WITHOUT Google data and without inventing visit numbers.
// No free, legitimate source measures visits for small sites (SimilarWeb/Semrush/Ahrefs are paid or
// block scripts; CrUX/PageSpeed are Google APIs). So `monthlyVisits` stays null; the comparable numbers are
// ranks, each with its source URL.
// Evidence used (all free, no keys):
//  - Tranco top-1M list (tranco-list.eu; combines Cloudflare Radar, Umbrella, Majestic, Farsight, CrUX ranks).
//    Downloaded once, cached under server/cache/tranco/, refreshed every 30 days. Small lenders are not in it.
//  - Common Crawl web graph domain rank (commoncrawl.js): harmonic-centrality link rank of 145.6M domains,
//    built from the last 3 monthly crawls. Ranks nearly every small lender, so they are comparable.
//    It is link popularity, not visits. Calibration against Tranco (smoke-traffic.js --calibrate,
//    400 .com sites per band, Dec 2026): median CC rank of Tranco 10k-100k sites 0.38M, 100k-300k 0.98M,
//    300k-600k 2.7M, 600k-900k 7.4M, 900k-1M 13.6M (wide spread: p25-p75 is ~2 orders of magnitude).
//  - Wayback Machine CDX: distinct days the homepage was archived in the last 12 months, in the last
//    3 months, and how many of the 12 months had a capture + first capture year.
//  - RDAP: domain registration year.
//  - sitemap.xml: number of URLs, blog posts and the newest blog post date.
// Cloudflare Radar domain pages need an API token -> not used directly (Radar is one of Tranco's inputs).
//
// Tiers (see TIER_RULES):
//  high   = Tranco rank <= 300,000 (a top-300k site worldwide; kiavi.com ≈ 270k in Dec 2026)
//  medium = Tranco rank 300,001–1,000,000, OR CC link rank <= 10M (as linked as a typical Tranco ~900k
//           site; rcncapital.com 5.7M, limaone.com 6.1M), OR CC low + a large footprint (>= 4 points)
//  low    = linked from the main web graph (CC rank > 10M, e.g. fundedcapital.com 23M), OR not linked /
//           not in the graph but some footprint (archived regularly, real sitemap or a live blog)
//  none   = not in the CC graph (or only isolated pages link to it) and no footprint, or the site does not load
// Without the CC index (not built) the old Tranco + footprint rules apply unchanged.
//
// Chrome UX Report (crux.js, real Chrome usage, the strongest real-usage signal we have) decides the tier when
// it could be checked: CrUX top 1M or better = high, top 5M / 10M = medium, top 50M = low; Tranco can still lift
// it (a Tranco-ranked site keeps its Tranco tier). NOT in CrUX = fewer real Chrome visitors than CrUX's public
// minimum (our calibration: at most a few hundred visits a month), so the tier is at most low whatever the link
// rank or footprint say (unless Tranco ranks it). CrUX not readable -> the rules above, unchanged.
// visitBand (visitBands.js): an ESTIMATED monthly-visits range from the CrUX bucket + Tranco + CC rank, with its
// basis and confidence. monthlyVisits stays null: never a point number.
import fs from 'node:fs';
import path from 'node:path';
import { CACHE_ROOT, fetchText, fetchJson, cached, politeWait, net } from './cache.js';
import { ccDomainRank, rankMeta, releasePage } from './commoncrawl.js';
import { cruxBucket, SHARD_REPO } from './crux.js';
import { visitBand } from './visitBands.js';

const TRANCO_DIR = path.join(CACHE_ROOT, 'tranco');
const MONTH = 30 * 86400000;

export const TIER_RULES = {
  highRank: 300_000,
  mediumRank: 1_000_000,
  wayback: [[25, 2], [8, 1]],       // capture-days in last 12 months -> points
  sitemap: [[300, 2], [60, 1]],     // sitemap URLs -> points
  blogFreshDays: 90,                // a blog post newer than this -> 1 point
  mediumFootprint: 4,
  ccMediumRank: 10_000_000,         // CC link rank <= this -> medium (between the medians of Tranco 600k-900k and 900k-1M sites)
  ccLowRank: 130_000_000,           // CC link rank <= this (and linked) -> low; the linked part of the graph ends at 129.8M
  cruxHigh: 1_000_000,              // CrUX bucket <= this (top 1M) -> high
  cruxMedium: 10_000_000,           // CrUX bucket <= this (top 5M / 10M) -> medium; top 50M -> low
};

// ---------- Tranco ----------

let trancoMap = null;
let trancoMeta = null;

function newestLocalList() {
  try {
    const files = fs.readdirSync(TRANCO_DIR).filter((f) => /^tranco-\w+\.csv$/.test(f))
      .map((f) => ({ f, t: fs.statSync(path.join(TRANCO_DIR, f)).mtimeMs })).sort((a, b) => b.t - a.t);
    return files[0] ? { file: path.join(TRANCO_DIR, files[0].f), id: files[0].f.slice(7, -4), mtime: files[0].t } : null;
  } catch { return null; }
}

async function downloadTranco() {
  const meta = await fetchJson('https://tranco-list.eu/api/lists/date/latest', { ns: 'tranco-meta', maxAgeDays: 1 });
  if (!meta?.list_id) return null;
  fs.mkdirSync(TRANCO_DIR, { recursive: true });
  const file = path.join(TRANCO_DIR, `tranco-${meta.list_id}.csv`);
  if (!fs.existsSync(file)) {
    const res = await fetch(`https://tranco-list.eu/download/${meta.list_id}/1000000`, { signal: AbortSignal.timeout(180000) });
    if (!res.ok) return null;
    const text = await res.text();
    if (!/^1,/.test(text)) return null;
    fs.writeFileSync(file, text);
  }
  return { file, id: meta.list_id, mtime: Date.now() };
}

/** Load the Tranco list (download when missing / older than 30 days). Returns { id } or null. */
export async function loadTranco() {
  if (trancoMap) return trancoMeta;
  let local = newestLocalList();
  if ((!local || Date.now() - local.mtime > MONTH) && !net.offline) local = (await downloadTranco().catch(() => null)) || local;
  if (!local) return null;
  const map = new Map();
  const text = fs.readFileSync(local.file, 'utf8');
  let i = 0;
  while (i < text.length) {
    let j = text.indexOf('\n', i);
    if (j < 0) j = text.length;
    const c = text.indexOf(',', i);
    if (c > i && c < j) map.set(text.slice(c + 1, j).trim(), Number(text.slice(i, c)));
    i = j + 1;
  }
  trancoMap = map;
  trancoMeta = { id: local.id, date: new Date(local.mtime).toISOString().slice(0, 10), size: map.size };
  return trancoMeta;
}

/** Tranco rank for a root domain (null = not in top 1M). Test hook: setTrancoForTests(map). */
export function trancoRank(domain) { return trancoMap?.get(String(domain || '').toLowerCase()) ?? null; }
export function setTrancoForTests(map, meta = { id: 'TEST', date: '2026-12-09', size: map.size }) { trancoMap = map; trancoMeta = meta; }

// ---------- Wayback / RDAP / sitemap ----------

const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');

/** Pure: CDX day list (one yyyymmdd... line per archived day) -> finer counts. */
export function waybackCounts(body, { now = new Date() } = {}) {
  const days = String(body || '').split('\n').map((l) => l.trim()).filter((l) => /^\d{8}/.test(l)).map((l) => l.slice(0, 8));
  const cut3m = ymd(new Date(now.getTime() - 91 * 86400000));
  const months = new Set(days.map((d) => d.slice(0, 6)));
  return { days12m: days.length, days3m: days.filter((d) => d >= cut3m).length, months12m: months.size };
}

export async function waybackFacts(domain, { now = new Date() } = {}) {
  return cached('wayback2', `${domain}|${ymd(now).slice(0, 6)}`, 30, async () => {
    const from = new Date(now.getTime() - 365 * 86400000);
    await politeWait('web.archive.org', 2000);
    const r = await fetchText(`https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(domain)}&from=${ymd(from)}&fl=timestamp&collapse=timestamp:8&filter=statuscode:200&limit=400`, { ns: 'wayback-raw', maxAgeDays: 30, gapMs: 2000, timeoutMs: 40000 });
    if (r.status !== 200) return { ok: false, error: r.error || `HTTP ${r.status}` };
    const counts = waybackCounts(r.body, { now });
    await politeWait('web.archive.org', 2000);
    const f = await fetchText(`https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(domain)}&fl=timestamp&limit=1`, { ns: 'wayback-raw', maxAgeDays: 180, gapMs: 2000, timeoutMs: 40000 });
    const firstYear = f.status === 200 && /^\d{4}/.test(f.body.trim()) ? Number(f.body.trim().slice(0, 4)) : null;
    return { ok: true, ...counts, firstYear, url: `https://web.archive.org/web/*/${domain}` };
  }, (v) => v.ok);
}

export async function rdapFacts(domain) {
  return cached('rdap', domain, 180, async () => {
    const j = await fetchJson(`https://rdap.org/domain/${encodeURIComponent(domain)}`, { ns: 'rdap-raw', maxAgeDays: 180, gapMs: 1500 });
    if (!j) return { ok: false };
    const reg = (j.events || []).find((e) => /registration/i.test(e.eventAction))?.eventDate || null;
    return { ok: true, registered: reg ? reg.slice(0, 10) : null, url: `https://rdap.org/domain/${domain}` };
  }, (v) => v.ok);
}

/** Pure: parse a sitemap or sitemap index. */
export function parseSitemap(xml) {
  const s = String(xml || '');
  const isIndex = /<sitemapindex[\s>]/i.test(s);
  const entries = [];
  const re = isIndex ? /<sitemap>([\s\S]*?)<\/sitemap>/gi : /<url>([\s\S]*?)<\/url>/gi;
  for (const m of s.matchAll(re)) {
    const loc = m[1].match(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]]+?)\s*(?:\]\]>)?\s*<\/loc>/i)?.[1] || null;
    const lastmod = m[1].match(/<lastmod>\s*([^<]+?)\s*<\/lastmod>/i)?.[1] || null;
    if (loc) entries.push({ loc, lastmod });
  }
  return { isIndex, entries };
}

const BLOG_URL = /\/(blog|news|articles?|posts?|insights|resources|learn|education)\/[^/?#]+/i;
const BLOG_MAP = /post-sitemap|posts?[-_]sitemap|blog|article|news/i;

export async function sitemapFacts(origin, { now = new Date() } = {}) {
  return cached('sitemap', origin, 14, async () => {
    const robots = await fetchText(`${origin}/robots.txt`, { ns: 'site', maxAgeDays: 14 });
    const fromRobots = robots.status === 200 ? [...robots.body.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1]) : [];
    const candidates = [...new Set([...fromRobots, `${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`, `${origin}/wp-sitemap.xml`])].slice(0, 4);
    let root = null; let rootUrl = null;
    for (const u of candidates) {
      const r = await fetchText(u, { ns: 'site', maxAgeDays: 14 });
      if (r.status === 200 && /<(urlset|sitemapindex)[\s>]/i.test(r.body)) { root = parseSitemap(r.body); rootUrl = u; break; }
    }
    if (!root) return { ok: true, found: false, urls: 0, blogPosts: 0, latestBlogPost: null, latestLastmod: null };
    let urls = []; let truncated = false;
    if (root.isIndex) {
      const kids = [...root.entries].sort((a, b) => (BLOG_MAP.test(b.loc) ? 1 : 0) - (BLOG_MAP.test(a.loc) ? 1 : 0));
      for (const k of kids.slice(0, 8)) {
        const r = await fetchText(k.loc, { ns: 'site', maxAgeDays: 14 });
        if (r.status !== 200) continue;
        const kid = parseSitemap(r.body);
        urls = urls.concat(kid.entries.map((e) => ({ ...e, blog: BLOG_MAP.test(k.loc) || BLOG_URL.test(e.loc) })));
      }
      truncated = kids.length > 8;
    } else {
      urls = root.entries.map((e) => ({ ...e, blog: BLOG_URL.test(e.loc) }));
    }
    const dates = (list) => list.map((e) => e.lastmod && Date.parse(e.lastmod)).filter(Number.isFinite).sort((a, b) => b - a);
    const blog = urls.filter((e) => e.blog);
    const lb = dates(blog)[0]; const la = dates(urls)[0];
    return {
      ok: true, found: true, url: rootUrl, urls: urls.length, truncated, blogPosts: blog.length,
      latestBlogPost: lb ? new Date(lb).toISOString().slice(0, 10) : null,
      latestLastmod: la ? new Date(la).toISOString().slice(0, 10) : null,
    };
  });
}

// ---------- tier (pure) ----------

const pointsFor = (v, table) => { for (const [min, p] of table) if ((v ?? 0) >= min) return p; return 0; };
const TIERS = ['none', 'low', 'medium', 'high'];
const fmt = (n) => Number(n).toLocaleString('en-US');
const millions = (n) => `${(n / 1e6).toFixed(1)}M`;

/**
 * Pure: tier + evidence from collected facts.
 * facts: { reachable, trancoRank, trancoId, cc, ccRelease, wayback, rdap, sitemap, crux }
 *   cc: undefined = CC index not available, null = domain not in the CC web graph, else ccDomainRank() result.
 *   crux: cruxBucket() result (inCrux true / false; null or missing = not checked).
 */
export function trafficTier(facts, { now = new Date(), rules = TIER_RULES } = {}) {
  const ev = [];
  const cr = facts.crux && facts.crux.inCrux != null ? facts.crux : null;
  if (cr?.inCrux) ev.push(`Chrome UX Report ${cr.month || ''}: ${cr.label} sites by real Chrome usage${cr.subdomain ? ` (its subdomain ${cr.origin})` : ''}`.replace(/ +/g, ' '));
  else if (cr) ev.push(`not in the Chrome UX Report ${cr.month || ''} (fewer real Chrome visitors than its public minimum)`.replace(/ +/g, ' '));
  const r = facts.trancoRank;
  if (r) ev.push(`Tranco rank ${fmt(r)} (list ${facts.trancoId || '?'})`);
  else if (facts.trancoId) ev.push(`not in Tranco top 1M (list ${facts.trancoId})`);
  const cc = facts.cc;
  if (cc) ev.push(`Common Crawl link rank ${fmt(cc.hcRank)} of ${millions(cc.total)} domains (top ${(100 - cc.percentile).toFixed(cc.percentile > 99 ? 2 : 1)}%, ${cc.release}${cc.linked === false ? '; only isolated pages link to it' : ''})`);
  else if (cc === null) ev.push(`not in the Common Crawl web graph (${facts.ccRelease || '?'}: no crawled page links to it)`);
  let fp = 0;
  const w = facts.wayback;
  if (w?.ok) {
    fp += pointsFor(w.days12m, rules.wayback);
    const fine = w.days3m != null ? ` (${w.days3m} in the last 3 months, ${w.months12m} of 12 months)` : '';
    ev.push(`Wayback archived the homepage on ${w.days12m} day(s) in 12 months${fine}${w.firstYear ? `, first capture ${w.firstYear}` : ''}`);
  }
  const sm = facts.sitemap;
  let fresh = false;
  if (sm?.found) {
    fp += pointsFor(sm.urls, rules.sitemap);
    fresh = Boolean(sm.latestBlogPost && (now - new Date(sm.latestBlogPost)) / 86400000 <= rules.blogFreshDays);
    if (fresh) fp += 1;
    ev.push(`sitemap ${sm.urls}${sm.truncated ? '+' : ''} URLs, ${sm.blogPosts} blog post(s)${sm.latestBlogPost ? `, newest ${sm.latestBlogPost}` : ''}`);
  } else if (sm) ev.push('no sitemap');
  if (facts.rdap?.registered) ev.push(`domain registered ${facts.rdap.registered.slice(0, 4)}`);

  // Common Crawl rank -> tier floor for sites outside Tranco (null = no CC data, none = not linked at all).
  let ccTier = null;
  if (cc) ccTier = cc.linked === false ? 'none' : cc.hcRank <= rules.ccMediumRank ? 'medium' : cc.hcRank <= rules.ccLowRank ? 'low' : 'none';
  else if (cc === null) ccTier = 'none';
  const fpTier = fp >= rules.mediumFootprint ? 'medium' : fp >= 1 ? 'low' : 'none';

  let tier; let basis;
  if (facts.reachable === false) { tier = 'none'; basis = 'site down'; }
  else if (r && r <= rules.highRank) { tier = 'high'; basis = 'tranco'; }
  else if (r && r <= rules.mediumRank) { tier = 'medium'; basis = 'tranco'; }
  else if (!facts.trancoId && !w?.ok && !sm && cc === undefined) { tier = null; basis = null; } // nothing measured
  else if (ccTier) {
    // The CC rank is the main measure; the site's own footprint (archive days, sitemap, blog) can lift it one step.
    const i = TIERS.indexOf(ccTier);
    tier = TIERS.indexOf(fpTier) > i ? TIERS[i + 1] : ccTier; // never above 'medium' (fpTier tops out there)
    basis = tier === ccTier ? 'cc rank' : `cc rank + footprint ${fp} pt`;
  } else { tier = fpTier; basis = `footprint ${fp} pt`; }
  // Chrome UX Report (real usage) overrides the link / footprint estimate; Tranco can still lift it.
  let cruxTier = null;
  if (cr && facts.reachable !== false) {
    const trTier = r && r <= rules.highRank ? 'high' : r && r <= rules.mediumRank ? 'medium' : null;
    if (cr.inCrux) {
      cruxTier = cr.bucket <= rules.cruxHigh ? 'high' : cr.bucket <= rules.cruxMedium ? 'medium' : 'low';
      if (trTier && TIERS.indexOf(trTier) > TIERS.indexOf(cruxTier)) { tier = trTier; basis = `tranco (CrUX ${cr.label})`; }
      else { tier = cruxTier; basis = `CrUX ${cr.label}`; }
    } else if (!trTier) {
      cruxTier = 'low';
      const before = tier;
      tier = !tier ? 'none' : TIERS.indexOf(tier) > TIERS.indexOf('low') ? 'low' : tier;
      basis = tier === before ? `${basis}; not in CrUX` : `not in CrUX${before ? `, capped from ${before}` : ''}`;
    }
  }
  if (facts.reachable === false) ev.push('site does not load');
  return { tier, footprintPoints: fp, blogFresh: fresh, ccTier, cruxTier, evidence: tier ? `${tier} (${basis}): ${ev.join('; ')}` : `unknown: ${ev.join('; ') || 'no data'}` };
}

/** Collect traffic facts for a lender and compute the tier. */
export async function collectTraffic(lender, { siteUrl, reachable } = {}) {
  const domain = lender.domain;
  const meta = await loadTranco().catch(() => null);
  const origin = siteUrl ? new URL(siteUrl).origin : `https://${domain}`;
  let cc; try { cc = ccDomainRank(domain); } catch { cc = undefined; }
  const ccMeta = cc === undefined ? null : rankMeta();
  const [wayback, rdap] = [await waybackFacts(domain).catch(() => null), await rdapFacts(domain).catch(() => null)];
  const sitemap = reachable === false ? null : await sitemapFacts(origin).catch(() => null);
  const crux = await cruxBucket([domain, siteUrl].filter(Boolean)).catch((e) => ({ inCrux: null, error: String(e.message || e).slice(0, 120) }));
  const facts = { reachable, trancoRank: meta ? trancoRank(domain) : null, trancoId: meta?.id || null, cc, ccRelease: ccMeta?.release || null, wayback, rdap, sitemap, crux };
  const t = trafficTier(facts);
  const band = visitBand(facts);
  return {
    tier: t.tier,
    evidence: t.evidence,
    // Chrome UX Report popularity bucket (real Chrome usage, by origin). null = not in CrUX (or not checked: cruxChecked false).
    cruxBucket: crux?.inCrux ? crux.bucket : null,
    cruxLabel: crux?.inCrux != null ? crux.label : null,
    cruxChecked: crux?.inCrux != null,
    cruxOrigin: crux?.inCrux ? crux.origin : null,
    cruxMonth: crux?.month || null,
    cruxSourceUrl: crux?.sourceUrl || null,
    cruxError: crux?.inCrux == null ? crux?.error || 'not checked' : null,
    // ESTIMATED monthly visits range (visitBands.js); never a point number.
    ...band,
    trancoRank: facts.trancoRank,
    // Common Crawl web graph (link popularity over the last ~3 months of crawls; NOT visits).
    ccRank: cc ? cc.hcRank : null,              // harmonic-centrality rank, 1 = most central
    ccDomains: ccMeta ? ccMeta.total : null,     // how many domains that release ranks (145.6M)
    ccPercentile: cc ? cc.percentile : null,     // share of ranked domains it beats (99.2 = top 0.8%)
    ccInGraph: ccMeta ? Boolean(cc) : null,      // false = no crawled page links to the domain
    ccLinked: ccMeta ? Boolean(cc?.linked) : null, // false = not in graph, or only isolated pages link to it
    ccRelease: ccMeta?.release || null,
    waybackDays12m: wayback?.ok ? wayback.days12m : null,
    waybackDays3m: wayback?.ok && wayback.days3m != null ? wayback.days3m : null,
    waybackMonths12m: wayback?.ok && wayback.months12m != null ? wayback.months12m : null,
    onlineSince: wayback?.firstYear || null,
    domainRegistered: rdap?.registered || null,
    sitemapUrls: sitemap?.found ? sitemap.urls : sitemap ? 0 : null,
    blogPosts: sitemap?.found ? sitemap.blogPosts : null,
    latestBlogPost: sitemap?.latestBlogPost || null,
    sitemapLastmod: sitemap?.latestLastmod || null, // newest <lastmod> of any page in the sitemap
    footprintPoints: t.footprintPoints,
    monthlyVisits: null, // no free source measures visits for small sites; never estimated (see header)
    urls: [crux?.sourceUrl || (crux?.inCrux != null ? SHARD_REPO : null), meta && `https://tranco-list.eu/list/${meta.id}/1000000`, ccMeta && releasePage(ccMeta.release), wayback?.url, rdap?.url, sitemap?.url].filter(Boolean),
  };
}
