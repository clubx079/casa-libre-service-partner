// Organic search visibility (the free replacement for a paid SERP / keyword-ranking API).
// For each lender: a small fixed set of "money" queries for its main market + its brand name, run through the
// engine's FREE web search helper (SearXNG when configured, else the local ddgs helper: Yahoo / Bing /
// DuckDuckGo / Brave results). NOT Google: google.com/search captchas us and is never used.
// Results are cached PER QUERY (14 days), so lenders in the same city share them; queries go out one at a time
// with a polite gap. Paid search APIs (Serper, Brave API) are never used here, even when configured.
import { stateFrom } from '../sources/states.js';
import { cached, politeWait, sleep, net } from './cache.js';

export const TOP_N = 10;
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; } };
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/** Pure: the fixed query set for a lender's main market. Returns [{ q, kind: 'money'|'brand' }]. */
export function organicQueries(lender) {
  const s = stateFrom(lender?.hq?.state || (lender?.lendsIn || [])[0] || '');
  const st = s?.abbr || null;
  const stateName = s?.name || null;
  const city = clean(lender?.hq?.city);
  const out = [];
  const add = (q, kind) => { const t = clean(q); if (t && !out.some((x) => x.q.toLowerCase() === t.toLowerCase())) out.push({ q: t, kind }); };
  if (city && st) add(`hard money lender ${city} ${st}`, 'money');
  if (stateName) add(`private money lender ${stateName}`, 'money');
  if (city || stateName) add(`fix and flip loans ${city || stateName}`, 'money');
  if (stateName) add(`DSCR loan ${stateName}`, 'money');
  const company = clean(lender?.company).replace(/[",]/g, '');
  if (company) add(company, 'brand');
  return out;
}

/** Pure: 1-based rank of the first result on the lender's domain (subdomains count), null when absent. */
export function rankOf(results, domain) {
  const d = String(domain || '').toLowerCase().replace(/^www\./, '');
  if (!d) return null;
  const list = Array.isArray(results) ? results : [];
  for (let i = 0; i < list.length; i++) {
    const h = hostOf(list[i]?.url);
    if (h && (h === d || h.endsWith('.' + d))) return i + 1;
  }
  return null;
}

/**
 * Pure: the advertiser URL behind a search-engine ad redirect (Bing /aclick "u" parameter, DuckDuckGo y.js
 * "ad_domain"), or null when the result is not an ad. Ads are left out of the organic ranks.
 */
export function adTarget(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const h = u.hostname.toLowerCase();
  if (/(^|\.)bing\.com$/.test(h) && /^\/aclick/.test(u.pathname)) {
    let p = u.searchParams.get('u') || '';
    if (p.startsWith('a1')) p = p.slice(2);
    try {
      const dec = decodeURIComponent(Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
      return /^https?:\/\//i.test(dec) ? dec : 'ad';
    } catch { return 'ad'; }
  }
  if (/(^|\.)duckduckgo\.com$/.test(h) && u.pathname === '/y.js') { const d = u.searchParams.get('ad_domain'); return d ? `https://${d}` : 'ad'; }
  if (/(^|\.)(googleadservices\.com|doubleclick\.net)$/.test(h)) return 'ad';
  return null;
}

/**
 * Pure: per-query rows -> summary.
 * rows: [{ q, kind, results: [{url,engine}] | null }]
 */
export function summarizeOrganic(rows, domain, { engine = null, topN = TOP_N } = {}) {
  const d = String(domain || '').toLowerCase().replace(/^www\./, '');
  const onDomain = (u) => { const h = hostOf(u); return Boolean(h && d && (h === d || h.endsWith('.' + d))); };
  const queries = rows.map((r) => {
    if (!Array.isArray(r.results)) return { q: r.q, kind: r.kind, rank: null, checked: false, results: 0, topUrl: null, engine: null, sponsored: false };
    const all = r.results.slice(0, topN);
    const ads = all.map((x) => adTarget(x?.url)).filter(Boolean);
    const top = all.filter((x) => !adTarget(x?.url));
    const rank = rankOf(top, domain);
    return { q: r.q, kind: r.kind, rank, checked: true, results: top.length, topUrl: top[0]?.url || null, url: rank ? top[rank - 1].url : null,
      engine: all[0]?.engine || null, sponsored: ads.some(onDomain) };
  });
  const money = queries.filter((q) => q.kind === 'money' && q.checked);
  const ranks = money.map((q) => q.rank).filter(Boolean);
  const brand = queries.find((q) => q.kind === 'brand');
  const engines = [...new Set(queries.map((q) => q.engine).filter(Boolean))];
  const checked = queries.filter((q) => q.checked).length;
  // "top N" = the most results any engine returned for these searches (ddgs usually returns 7-10).
  const n = Math.max(0, ...queries.map((q) => q.results));
  const sponsoredQueries = queries.filter((q) => q.sponsored).map((q) => q.q);
  return {
    queries,
    checked: checked > 0,
    bestRank: ranks.length ? Math.min(...ranks) : null,
    rankingQueries: ranks.length,
    moneyQueries: money.length,
    brandFirst: brand?.checked ? brand.rank === 1 : null,
    brandRank: brand?.checked ? brand.rank : null,
    // An ad for the lender's own domain seen among these results (Bing / DuckDuckGo ad redirect): paid search evidence.
    sponsoredSeen: sponsoredQueries.length > 0,
    sponsoredQueries,
    engine: engine ? `${engine}${engines.length ? ` (${engines.join(', ')})` : ''}` : engines.join(', ') || null,
    note: 'not Google; free search engine results',
    evidence: !checked ? 'search not available' : `${ranks.length} of ${money.length} market searches show the site in the top ${n}${ranks.length ? ` (best #${Math.min(...ranks)})` : ''}; brand search: ${!brand?.checked ? 'not checked' : brand.rank === 1 ? 'own site first' : brand.rank ? `own site #${brand.rank}` : `own site not in the top ${brand.results}`}${sponsoredQueries.length ? `; its own ad shown for: ${sponsoredQueries.join(', ')}` : ''}`,
  };
}

/** The free search to use: SearXNG when configured, else the local ddgs helper. null when neither runs. */
export async function defaultOrganicSearch() {
  const { config } = await import('../../config.js');
  if (config.searxngUrl) {
    const { httpJson } = await import('../../http.js');
    return { name: 'searxng', search: async (q) => {
      try {
        const d = await httpJson(`${config.searxngUrl.replace(/\/$/, '')}/search?format=json&q=${encodeURIComponent(q)}`);
        return (d.results || []).map((r) => ({ title: r.title, url: r.url, snippet: r.content || '', engine: (r.engines || [r.engine]).filter(Boolean).join('+') || 'searxng' }));
      } catch { return null; }
    } };
  }
  if (!config.freeSearch) return null;
  const { freeSearch, freeSearchAvailable } = await import('../../searchHelper.js');
  if (!freeSearchAvailable()) return null;
  return { name: 'ddgs (free)', search: (q) => freeSearch(q, TOP_N) };
}

/**
 * Organic visibility for a lender. opts: { search: {name, search(q)} | null, gapMs }.
 * Returns the summary, or { checked: false, skipped: reason } when no free search helper is available.
 */
export async function collectOrganic(lender, opts = {}) {
  const domain = lender.domain;
  const queries = organicQueries(lender);
  const helper = opts.search !== undefined ? opts.search : net.offline ? null : await defaultOrganicSearch().catch(() => null);
  const base = { queries: [], checked: false, bestRank: null, rankingQueries: 0, moneyQueries: 0, brandFirst: null, brandRank: null, sponsoredSeen: null, sponsoredQueries: [], engine: null, note: 'not Google; free search engine results' };
  if (!domain) return { ...base, skipped: 'no domain', evidence: 'skipped: no domain' };
  if (!queries.length) return { ...base, skipped: 'no city, state or company name to search', evidence: 'skipped: no market or name to search' };
  if (!helper?.search) return { ...base, skipped: 'no free web search helper available', evidence: 'skipped: no free web search helper available' };
  const rows = [];
  for (const { q, kind } of queries) {
    const results = await cached('organic-serp', `${helper.name}|${q.toLowerCase()}`, 14, async () => {
      // One retry after a pause when the engines throttle us (the helper then answers null).
      for (const pause of [0, opts.retryMs ?? 8000]) {
        if (pause) await sleep(pause);
        await politeWait('organic-search', opts.gapMs ?? 2500);
        const r = await helper.search(q);
        if (Array.isArray(r)) return r.slice(0, TOP_N).map((x) => ({ url: x.url, title: String(x.title || '').slice(0, 160), engine: x.engine || null }));
      }
      return null;
    }, (v) => Array.isArray(v) && v.length > 0);
    rows.push({ q, kind, results });
  }
  const out = summarizeOrganic(rows, domain, { engine: helper.name });
  return out.checked ? out : { ...out, skipped: 'search returned nothing (helper down or throttled)', evidence: 'search returned nothing (helper down or throttled)' };
}
