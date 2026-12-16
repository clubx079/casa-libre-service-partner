// discoverLenders(): runs the lender directories, merges their entries into one lender record per
// company (root domain, else slug(company)+state), resolves missing websites and applies the blocklist.
import { newLender, normCompany, lenderId, rootDomainOf, mergeLenders } from '../schema.js';
import { normalizePhone, NON_OWNED_HOSTS, isGenericEmail } from '../../extract.js';
import { applyBlocklist, bigLenderMatch, bankOrCreditUnionByName, nonLenderByName, sizeVerdict, excludedMatch, miamiDadeHq, lenderBoardMatch } from '../blocklist.js';
import { createFetcher } from './fetch.js';
import { resolveStates } from './states.js';
import { discoverSfra } from './sfranalytics.js';
import { discoverPll } from './privatelenderlink.js';
import { discoverFlipperforce } from './flipperforce.js';
import { discoverAapl, parseAaplListing, trimAaplListing, isAaplListingUrl } from './aapl.js';
import { discoverBiggerpockets } from './biggerpockets.js';
import { discoverMaps } from './maps.js';
import { discoverHmh } from './hardmoneyhome.js';
import { discoverLenderly } from './lenderly.js';
import { discoverPllDeals, loadPllDeals, funderEntry } from './pllDeals.js';
import { discoverCaDre } from './caDre.js';
import { discoverReiClubs } from './reiclubs.js';
import { createDirectoryLookup } from './directoryLookup.js';
import { mergeEvidence } from './evidence.js';
import { resolveWebsite } from './resolveWebsite.js';
import { createSfraMatcher } from './sfraMatch.js';
import { knownMatch } from '../known.js';
import { trace, TOOLS } from '../trace.js';

export const DEFAULT_SOURCES = ['sfranalytics', 'privatelenderlink', 'flipperforce', 'aapl', 'biggerpockets', 'hardmoneyhome', 'lenderly', 'pll_deals', 'ca_dre', 'reiclubs'];
// Order = trust for names/websites when sources disagree.
const SOURCE_RANK = {
  privatelenderlink: 1, pll_deals: 1.5, flipperforce: 2, aapl: 3, reiclub: 3.2, lenderly: 3.5, sfranalytics: 4, hardmoneyhome: 4.5, ca_dre: 4.7,
  biggerpockets: 5, google_maps: 6,
};

// Human names of the discovery layers for the research trail (lender.trace).
const SOURCE_LABEL = {
  sfranalytics: 'sfranalytics recorded loans', privatelenderlink: 'privatelenderlink', flipperforce: 'FlipperForce lender directory',
  aapl: 'AAPL member list', biggerpockets: 'BiggerPockets lender finder', google_maps: 'Google Maps',
  hardmoneyhome: 'HardMoneyHome lender directory', lenderly: 'Lenderly lender directory', pll_deals: 'PrivateLenderLink funded deals',
  ca_dre: 'California DRE threshold-broker list', reiclub: 'Investor-club vendor list',
};
const labelOf = (e) => SOURCE_LABEL[e.discoveredFrom?.source] || e.discoveredFrom?.source || 'directory';
const toolOf = (e) => (e.discoveredFrom?.source === 'google_maps' ? TOOLS.browser : TOOLS.fetch);

const GENERIC_TAIL = /^(capital|lending|lender|loans?|financial|finance|funding|mortgage|investments?|partners|services|group|company|holdings|fund|private lending|real estate)( |$)/;

/** Grouping key for a company name ("Easy Street Capital LLC" -> "easy street capital"). */
export const nameKey = (name) => normCompany(String(name || '').replace(/\(.*?\)/g, ' ')).replace(/^the /, '');

/** "LENDYX LLC" -> "Lendyx LLC"; mixed-case names are kept. */
export function displayName(name) {
  const s = String(name || '').replace(/\s+/g, ' ').trim();
  if (!s || /[a-z]/.test(s)) return s;
  return s.toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase())
    .replace(/\b(Llc|Lp|Llp|Inc|Spv|Usa|Ii|Iii|Iv|Dscr|Fl|Tx|Ny|Ca)\b/g, (m) => m.toUpperCase());
}

/** Strip a name down to its core when everything after it is generic ("easy street capital" -> "easy street"). */
function coreKey(key) {
  const words = key.split(' ');
  for (let i = 1; i < words.length; i++) {
    let rest = words.slice(i).join(' ');
    while (rest && GENERIC_TAIL.test(rest)) rest = rest.replace(GENERIC_TAIL, '').trim();
    const head = words.slice(0, i);
    if (!rest && head.join('').length >= 5 && head.some((w) => !GENERIC_TAIL.test(w))) return head.join(' ');
  }
  return key;
}

/** Numbered vehicles of one sponsor ("atab 5", "atab 16", "snap home funding i") -> "atab" / "snap home funding". */
function seriesKey(key) {
  const head = key.replace(/(?: (?:series|fund|trust|spv|reit))?(?: (?:[0-9]{1,4}|[ivx]{1,4}|[a-h]))+$/, '').trim();
  if (head === key || head.replace(/ /g, '').length < 4) return null;
  if (head.split(' ').every((w) => GENERIC_TAIL.test(w))) return null;
  return head;
}

function ownDomain(website) {
  if (!website) return null;
  const d = rootDomainOf(website);
  if (!d || NON_OWNED_HOSTS.test(d)) return null;
  return d;
}

const NATIONAL_LISTS = new Set(['hardmoneyhome', 'lenderly', 'ca_dre']);

/** Union-find grouping of raw entries by name key, core name and own domain. */
export function groupEntries(entries) {
  const parent = entries.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a, b) => { const x = find(a); const y = find(b); if (x !== y) parent[Math.max(x, y)] = Math.min(x, y); };
  const byKey = new Map();
  const link = (k, i) => { if (!k) return; if (byKey.has(k)) union(byKey.get(k), i); else byKey.set(k, i); };
  entries.forEach((e, i) => {
    const k = nameKey(e.company);
    // Nationwide directories (one list for all states) hold namesakes in different states: their names link
    // only within one state; other sources keep linking by name anywhere, as before.
    const st = e.hq?.state || e.regionState || '';
    const pre = NATIONAL_LISTS.has(e.discoveredFrom?.source) ? (st ? `|${st}` : null) : '';
    const nameLink = (key) => { if (pre !== null) link(key + pre, i); if (st && pre === '') link(key + '|' + st, i); };
    nameLink('n:' + k);
    nameLink('c:' + coreKey(k));
    const sk = seriesKey(k);
    if (sk) { nameLink('n:' + sk); nameLink('c:' + coreKey(sk)); }
    for (const a of e.aliases || []) nameLink('n:' + nameKey(a));
    if (e.sourceProfileUrl) link('p:' + e.sourceProfileUrl, i);
    const d = ownDomain(e.website);
    if (d) link('d:' + d, i);
  });
  const groups = new Map();
  entries.forEach((e, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(e); });
  return [...groups.values()];
}

const srcOf = (e) => e.discoveredFrom?.source || 'unknown';
const byRank = (a, b) => (SOURCE_RANK[srcOf(a)] || 9) - (SOURCE_RANK[srcOf(b)] || 9);

/** Headline activity from every region/scope seen: the largest 12-month count in a state/metro, else the largest count. */
export function activityFrom(byRegion) {
  if (!byRegion?.length) return null;
  const twelve = byRegion.filter((r) => /12 months/.test(r.period) && !/national/i.test(r.scope || ''));
  const head = (twelve.length ? twelve : byRegion).slice().sort((a, b) => b.loans - a.loans)[0];
  return { loans: head.loans, period: head.period, source: head.source, url: head.url, scope: head.scope, byRegion };
}

/** Research trail of the directory layers that produced a lender: website, HQ and activity per layer. */
function traceSources(lender, group) {
  // One layer per source and page kind: state/metro lists ("AAPL member list (TX/FL)") or profile pages.
  const layers = new Map();
  for (const e of group) {
    const k = `${labelOf(e)}|${e.regionState ? 'list' : 'profile'}`;
    if (!layers.has(k)) layers.set(k, []);
    layers.get(k).push(e);
  }
  for (const [k, es] of layers) {
    const states = [...new Set(es.map((e) => e.regionState).filter(Boolean))];
    const layer = k.endsWith('|list') ? `${labelOf(es[0])} (${states.join('/')})` : `${labelOf(es[0])} profile page`;
    const tool = toolOf(es[0]);
    const url = es[0].sourceProfileUrl || es[0].discoveredFrom?.url || null;
    const site = es.find((e) => ownDomain(e.website));
    const other = es.find((e) => e.website && !ownDomain(e.website));
    if (site) trace(lender, { stage: 'discover', field: 'website', layer, tool, result: 'found', detail: site.website, url: site.sourceProfileUrl || url });
    else if (other) trace(lender, { stage: 'discover', field: 'website', layer, tool, result: 'rejected', detail: `listed link ${other.website} is not the lender's own site`, url });
    else trace(lender, { stage: 'discover', field: 'website', layer, tool, result: 'none', detail: 'listing shows no website', url });
    const hq = es.find((e) => e.hq?.city || e.hq?.state || e.hq?.address);
    if (hq) trace(lender, { stage: 'discover', field: 'hq', layer, tool, result: 'found', detail: hq.hq.address || [hq.hq.city, hq.hq.state].filter(Boolean).join(', '), url: hq.sourceProfileUrl || url });
    else trace(lender, { stage: 'discover', field: 'hq', layer, tool, result: 'none', detail: 'listing shows no HQ', url });
    const act = es.filter((e) => e.activity?.loans != null).sort((a, b) => b.activity.loans - a.activity.loans)[0];
    const ev = mergeEvidence(...es.map((e) => e.activityEvidence))[0];
    if (act) trace(lender, { stage: 'discover', field: 'activity', layer, tool, result: 'found', detail: `${act.activity.loans} loans, ${act.activity.period}, ${act.activity.scope || ''}${es.length > 1 ? ` (${es.length} rows)` : ''}${ev?.kind === 'funded_deal' ? `; latest: ${ev.detail}` : ''}`, url: act.activity.url });
    else if (ev) trace(lender, { stage: 'discover', field: 'activity', layer, tool, result: 'found', detail: `${ev.kind.replace(/_/g, ' ')}: ${ev.detail}`, url: ev.url || url });
    else trace(lender, { stage: 'discover', field: 'activity', layer, tool, result: 'none', detail: 'no loan count on this listing', url });
  }
}

/** Fold an extra raw entry (e.g. a matched SFR Analytics profile) into a built lender record. */
export function absorbEntry(lender, e) {
  if (e.discoveredFrom) lender.discoveredFrom.push(e.discoveredFrom);
  if (e.activity?.loans != null) {
    const byRegion = (lender.activity?.byRegion || []).slice();
    if (!byRegion.some((r) => r.url === e.activity.url && r.scope === e.activity.scope)) {
      byRegion.push({ loans: e.activity.loans, period: e.activity.period, source: e.activity.source, url: e.activity.url, scope: e.activity.scope, state: e.activity.state || null, last90: e.activity.last90 ?? null, lastLoan: e.activity.lastLoan || null, detail: e.discoveredFrom?.detail || null });
    }
    lender.activity = activityFrom(byRegion);
  }
  lender.products = [...new Set([...(lender.products || []), ...(e.products || [])])];
  lender.discovery ||= {};
  lender.discovery.size ||= {};
  for (const [k, v] of Object.entries(e.size || {})) if (v != null && lender.discovery.size[k] == null) lender.discovery.size[k] = v;
  if (e.topStates?.length && !lender.discovery.topStates?.length) lender.discovery.topStates = e.topStates;
  if (e.sourceProfileUrl) lender.discovery.sourceProfiles = [...new Set([...(lender.discovery.sourceProfiles || []), e.sourceProfileUrl])];
  if (e.activityEvidence?.length) lender.discovery.activityEvidence = mergeEvidence(lender.discovery.activityEvidence, e.activityEvidence);
  if (e.licenses?.length) lender.discovery.licenses = [...(lender.discovery.licenses || []), ...e.licenses.filter((x) => !(lender.discovery.licenses || []).some((y) => y.license === x.license))];
  return lender;
}

/** Business emails listed by directories (with their source page), deduped by address. */
function listedEmails(g) {
  const out = [];
  for (const e of g) {
    const v = String(e.email?.value || '').toLowerCase();
    if (v && !out.some((x) => x.value === v)) out.push({ value: v, source: e.email.source, url: e.email.url, status: 'unknown', generic: isGenericEmail(v) });
  }
  return out;
}

/** Build one lender record from a group of raw entries (no network). */
export function buildLender(group, now = new Date().toISOString()) {
  const g = group.slice().sort(byRank);
  const withSite = g.find((e) => ownDomain(e.website));
  const company = displayName((withSite || g[0]).company);
  const aliases = [...new Set(g.flatMap((e) => [e.company, ...(e.aliases || [])]).map(displayName).filter((n) => n && n !== company))];
  const hqEntry = g.find((e) => e.hq?.city || e.hq?.state || e.hq?.address);
  const hq = { city: hqEntry?.hq?.city || null, state: hqEntry?.hq?.state || null, address: hqEntry?.hq?.address || null };
  const regionState = g.map((e) => e.regionState).find(Boolean) || null;

  // Activity: every region/scope we saw; the headline is the largest 12-month count in a state/metro.
  const byRegion = [];
  for (const e of g) {
    const a = e.activity;
    if (!a || a.loans == null) continue;
    if (byRegion.some((r) => r.url === a.url && r.scope === a.scope)) continue;
    byRegion.push({ loans: a.loans, period: a.period, source: a.source, url: a.url, scope: a.scope, state: a.state || null, last90: a.last90 ?? null, lastLoan: a.lastLoan || null, detail: e.discoveredFrom?.detail || null });
  }
  const activity = activityFrom(byRegion);

  const phones = [];
  for (const e of g) {
    if (!e.phone?.value) continue;
    const p = normalizePhone(e.phone.value, 'US');
    if (p && !phones.some((x) => x.e164 === p.e164)) phones.push({ value: e.phone.value, e164: p.e164, type: p.type || null, source: e.phone.source, url: e.phone.url });
  }
  const people = [];
  for (const e of g) for (const p of e.people || []) {
    const ex = people.find((x) => nameKey(x.name) === nameKey(p.name));
    if (ex) ex.sources.push(...p.sources.filter((s) => !ex.sources.some((y) => y.url === s.url)));
    else people.push({ name: p.name, title: p.title ?? null, sources: [...p.sources] });
  }
  const size = {};
  for (const e of g) for (const [k, v] of Object.entries(e.size || {})) if (v != null && size[k] == null) size[k] = v;
  const li = g.find((e) => e.linkedinCompany);
  const gbp = g.find((e) => e.gbp)?.gbp || null;

  const website = withSite ? withSite.website : null;
  const domain = ownDomain(website);
  const lender = newLender({
    id: lenderId({ domain, company, state: hq.state || regionState }),
    company,
    domain,
    website,
    hq,
    discoveredFrom: g.map((e) => e.discoveredFrom).filter(Boolean),
    products: [...new Set(g.flatMap((e) => e.products || []))],
    activity,
    people,
    contacts: { business: { emails: listedEmails(g), phones, whatsapp: [] }, owner: { email: null, phone: null } },
    linkedin: li ? { company: { url: li.linkedinCompany, confidence: 'likely', source: srcOf(li) }, owner: null } : undefined,
    signals: gbp ? { gbp } : undefined,
    stages: { discover: now },
  });
  // Dedupe provenance (same page may list the lender twice).
  const seen = new Set();
  lender.discoveredFrom = lender.discoveredFrom.filter((p) => { const k = `${p.source}|${p.url}|${p.detail || ''}`; if (seen.has(k)) return false; seen.add(k); return true; });
  lender.discovery = {
    aliases,
    regionState,
    nmls: g.map((e) => e.nmls).find(Boolean) || null,
    size,
    topStates: g.map((e) => e.topStates).find((t) => t?.length) || [],
    sourceProfiles: [...new Set(g.map((e) => e.sourceProfileUrl).filter(Boolean))],
    descriptions: [...new Set(g.map((e) => e.description).filter(Boolean))].slice(0, 3),
    websiteFrom: withSite ? srcOf(withSite) : null,
  };
  // Dated funded deals, license status (activity evidence beyond loan counts) and licenses, when a source gave them.
  const evidence = mergeEvidence(...g.map((e) => e.activityEvidence));
  if (evidence.length) lender.discovery.activityEvidence = evidence;
  const licenses = g.flatMap((e) => e.licenses || []).filter((x, i, a) => a.findIndex((y) => y.license === x.license) === i);
  if (licenses.length) lender.discovery.licenses = licenses;
  traceSources(lender, g);
  return lender;
}

/** Funded deals of a lender: by its PrivateLenderLink profile URL, else by the exact name -> { deals, method } | null. */
export function matchDeals(idx, l) {
  for (const p of l.discovery?.sourceProfiles || []) {
    const k = /privatelenderlink\.com\/profile\//.test(p) ? p.replace(/\/?$/, '/') : null;
    if (k && idx.byFunder.has(k)) return { deals: idx.byFunder.get(k), method: 'PrivateLenderLink profile' };
  }
  const keys = new Set([l.company, ...(l.discovery?.aliases || [])].map(nameKey).filter((k) => k.replace(/ /g, '').length >= 5));
  for (const deals of idx.byFunder.values()) if (keys.has(nameKey(deals[0].funder))) return { deals, method: 'same name' };
  return null;
}

/** Cheap pre-check before spending a search on the website: big by name, bank/CU by name, size rule. */
function preBlocked(lender, thresholds) {
  for (const n of [lender.company, ...(lender.discovery?.aliases || [])]) if (bigLenderMatch(n, lender.domain) || excludedMatch(n, lender.domain)) return true;
  if (miamiDadeHq(lender.hq) || lenderBoardMatch(lender)) return true;
  if (bankOrCreditUnionByName(lender.company) || nonLenderByName(lender.company)) return true;
  return sizeVerdict(lender, thresholds).big;
}

// Rank candidates: real businesses that market to borrowers (directory listings, a website) with
// recorded small-to-mid activity first; anonymous single-purpose LLCs from the recordings last.
const DIRECTORY_SOURCES = new Set(['privatelenderlink', 'flipperforce', 'aapl', 'biggerpockets', 'google_maps', 'hardmoneyhome', 'lenderly', 'pll_deals', 'ca_dre', 'reiclub']);
function priority(l) {
  const srcs = new Set(l.discoveredFrom.map((d) => d.source));
  const loans = l.activity?.loans ?? 0;
  let p = Math.min(srcs.size, 4);
  if ([...srcs].some((s) => DIRECTORY_SOURCES.has(s))) p += 6;
  if (l.website) p += 3;
  if (loans >= 10) p += 6; else if (loans >= 3) p += 3; else if (l.activity) p += 1;
  if (/\d/.test(l.company) && !l.website) p -= 2; // "Con2444 LLC", "Atab 5 LLC"
  if (/\b(?:lend|lending|lender|loans?|funding|capital|financ|mortgage|credit)/i.test(l.company)) p += 1;
  return p;
}

export class StoppedError extends Error { constructor() { super('stopped (cancel or time budget)'); this.stopped = true; } }

export function stoppableFetcher(base, shouldStop = () => false) {
  return { ...base, get stats() { return base.stats; }, get: (...args) => (shouldStop() ? Promise.reject(new StoppedError()) : base.get(...args)) };
}

async function collect(gen, out, log, name) {
  try {
    for await (const e of gen) out.push(e);
  } catch (e) {
    log?.(e?.stopped ? `${name}: stopped early (${out.length} found so far)` : `${name}: failed: ${e.message}`);
  }
}

/**
 * discoverLenders({ states, counties, limit, onLender, log, ... }) -> Promise<lender[]>
 *
 * Options:
 *  states       ['FL','Texas',...] (empty = all states)
 *  counties     ['Miami-Dade', 'Harris'] — narrows metro pages (city/county words matched to metro names)
 *  limit        max non-blocked lenders to return (default 200)
 *  onLender     async (lender) => void, called once per returned lender, in priority order
 *  log          (msg) => void
 *  sources      default DEFAULT_SOURCES; add 'maps' for the Google Maps backup
 *  mapsCities   ['Miami, FL'] for the maps source; mapsQueries; mapsPerQuery
 *  sfraProfiles 'listed' (default) | 'all' | 'none'; pllProfiles (default true); maxProfiles
 *  resolveWebsites (default true): search the web for missing websites (free ddgs helper)
 *  includeBlocked (default false): also return blocked lenders (with lender.blocked set)
 *  thresholds   size-rule overrides (see blocklist.SIZE_DEFAULTS)
 *  excludeIds   Set of lender ids / domains already known (earlier runs, the workspace): skipped and not counted in limit
 *  sfraMatch    (default true when 'sfranalytics' is a source): look up unlisted lenders' SFR Analytics profiles by name
 *  shouldStop   () => boolean, checked between lenders
 *  resolveConcurrency (default 4): parallel website lookups
 *  hmhMaxProfiles (default 1500), dealMonths (funded-deal look-back, default 24), dealMatch (default true),
 *  reiClubs (club list override), directoryLookup (default true; false = no HardMoneyHome/Lenderly website lookup)
 *  fillNoWebsite (default true): false = never return lenders without a website, even when the limit is not reached
 *  now          Date for the deal look-back (tests)
 *  fetcher, search: injectable for tests
 *  stats        object filled with counters
 */
export async function discoverLenders(opts = {}) {
  const {
    counties = [], limit = 200, onLender, log, sources = DEFAULT_SOURCES, resolveWebsites = true,
    includeBlocked = false, thresholds, shouldStop = () => false, search, stats = {},
  } = opts;
  const states = resolveStates(opts.states);
  // Every source shares this fetcher: once a stop is requested (cancel or time budget) each request fails at once,
  // so long crawls (HardMoneyHome's first pass takes ~1 hour) end within one page instead of running to completion.
  const fetcher = stoppableFetcher(opts.fetcher || createFetcher({ namespace: 'lender-src', minIntervalMs: opts.minIntervalMs ?? 1500, log }), shouldStop);
  const raw = { sfranalytics: [], privatelenderlink: [], flipperforce: [], aapl: [], biggerpockets: [], maps: [], hardmoneyhome: [], lenderly: [], pll_deals: [], ca_dre: [], reiclubs: [] };
  const jobs = [];
  stats.sources = {};
  if (sources.includes('hardmoneyhome')) jobs.push(collect(discoverHmh({ states, fetcher, log, maxProfiles: opts.hmhMaxProfiles || 1500 }), raw.hardmoneyhome, log, 'hardmoneyhome'));
  if (sources.includes('lenderly')) jobs.push(collect(discoverLenderly({ states, fetcher, log }), raw.lenderly, log, 'lenderly'));
  if (sources.includes('pll_deals')) jobs.push(collect(discoverPllDeals({ states, fetcher, log, sinceMonths: opts.dealMonths || 24, now: opts.now || new Date() }), raw.pll_deals, log, 'pll_deals'));
  if (sources.includes('ca_dre')) jobs.push(collect(discoverCaDre({ states, fetcher, log, stats: (stats.sources.ca_dre = {}) }), raw.ca_dre, log, 'ca_dre'));
  if (sources.includes('reiclubs')) jobs.push(collect(discoverReiClubs({ states, fetcher, log, clubs: opts.reiClubs, stats: (stats.sources.reiclubs = {}) }), raw.reiclubs, log, 'reiclubs'));
  if (sources.includes('sfranalytics')) jobs.push(collect(discoverSfra({ states, counties, fetcher, log, profiles: opts.sfraProfiles || 'listed', maxProfiles: opts.maxProfiles || 2000 }), raw.sfranalytics, log, 'sfranalytics'));
  if (sources.includes('privatelenderlink')) jobs.push(collect(discoverPll({ states, counties, fetcher, log, profiles: opts.pllProfiles !== false, maxProfiles: opts.maxProfiles || 200 }), raw.privatelenderlink, log, 'privatelenderlink'));
  if (sources.includes('flipperforce')) jobs.push(collect(discoverFlipperforce({ states, fetcher, log }), raw.flipperforce, log, 'flipperforce'));
  if (sources.includes('aapl')) jobs.push(collect(discoverAapl({ states, fetcher, log }), raw.aapl, log, 'aapl'));
  if (sources.includes('biggerpockets')) jobs.push(collect(discoverBiggerpockets({ states, fetcher, log, maxPages: opts.bpMaxPages || 25 }), raw.biggerpockets, log, 'biggerpockets'));
  if (sources.includes('maps')) jobs.push(collect(discoverMaps({ cities: opts.mapsCities || [], queries: opts.mapsQueries, perQuery: opts.mapsPerQuery || 20, log, scrape: opts.mapsScrape }), raw.maps, log, 'maps'));
  await Promise.all(jobs);

  const entries = Object.values(raw).flat().filter((e) => e.company);
  stats.rawEntries = entries.length;
  stats.bySource = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v.length]));
  const now = new Date().toISOString();
  const candidates = groupEntries(entries).map((g) => buildLender(g, now));
  stats.candidates = candidates.length;
  log?.(`discover: ${entries.length} entries → ${candidates.length} candidate lenders`);

  // Pre-blocked ones (big, bank/CU, non-lender names) go last; they still get a record when includeBlocked.
  const ranked = candidates.map((l) => ({ l, pre: preBlocked(l, thresholds), p: priority(l) }))
    .sort((a, b) => (a.pre - b.pre) || (b.p - a.p) || ((b.l.activity?.loans ?? 0) - (a.l.activity?.loans ?? 0)));

  const out = [];
  const byDomain = new Map();
  const noSite = []; // lenders without a website, held back (see below)
  stats.blocked = {}; stats.websiteResolved = 0; stats.websiteMissing = 0; stats.duplicates = 0; stats.excluded = 0; stats.sfraMatched = 0;
  const excludeIds = opts.excludeIds instanceof Set ? opts.excludeIds : (Array.isArray(opts.excludeIds) ? new Set(opts.excludeIds) : null);
  const isExcluded = (l) => Boolean(knownMatch(l, excludeIds));
  // Recorded-loan activity for lenders the rankings did not list: their SFR Analytics profile, by exact name.
  const sfra = opts.sfraMatch !== false && sources.includes('sfranalytics') ? createSfraMatcher({ fetcher, log }) : null;
  // Funded deals of every lender (not only those the deal source listed here): matched by PLL profile or exact name.
  const dealsIdx = opts.dealMatch !== false && sources.includes('pll_deals') ? loadPllDeals({ fetcher, log, sinceMonths: opts.dealMonths || 24, now: opts.now || new Date() }).catch(() => null) : null;
  // Websites listed by HardMoneyHome / Lenderly for lenders that arrive without one (reads cached pages only; the
  // discovery sources above fill the cache when they run).
  const directory = opts.directoryLookup === false ? null : (opts.directory || createDirectoryLookup({ fetcher, log, cacheOnly: true }));

  async function prepare(entry) {
    const { l } = entry;
    if (isExcluded(l)) return;
    const T = (field, layer, tool, result, detail, url) => trace(l, { stage: 'discover', field, layer, tool, result, detail, url });
    const SFRA_LAYER = 'sfranalytics profile (name match)';
    if (!sfra) T('activity', SFRA_LAYER, TOOLS.fetch, 'skipped', 'sfranalytics source not used in this run');
    else if (l.discoveredFrom.some((d) => d.source === 'sfranalytics')) T('activity', SFRA_LAYER, TOOLS.fetch, 'skipped', 'already listed by sfranalytics');
    else {
      const m = await sfra.match(l).catch((e) => ({ failed: true, error: e.message }));
      if (m?.entry) {
        absorbEntry(l, m.entry);
        stats.sfraMatched++;
        T('activity', SFRA_LAYER, TOOLS.fetch, 'found', `${m.entry.activity?.loans ?? '?'} recorded loans in 12 months (national), matched by ${m.method}`, m.url);
      } else if (m?.unavailable) T('activity', SFRA_LAYER, TOOLS.fetch, 'failed', 'lender sitemap unavailable');
      else if (m?.failed) T('activity', SFRA_LAYER, TOOLS.fetch, 'failed', m.error || 'profile page did not load', m.url);
      else if (m?.rejected) T('activity', SFRA_LAYER, TOOLS.fetch, 'rejected', m.rejected, m.url);
      else T('activity', SFRA_LAYER, TOOLS.fetch, 'none', 'no profile under this name');
    }
    // AAPL member listings carry the member's own website, phone and address: free and exact.
    const AAPL_LAYER = 'AAPL member listing page';
    const aaplUrls = (l.discovery?.sourceProfiles || []).filter(isAaplListingUrl).slice(0, 2);
    if (aaplUrls.length && opts.aaplListings !== false) {
      if (l.website) T('website', AAPL_LAYER, TOOLS.fetch, 'skipped', 'website already known', aaplUrls[0]);
      else {
        for (const u of aaplUrls) {
          const page = await fetcher.get(u, { trim: trimAaplListing });
          const p = page ? parseAaplListing(page.html) : null;
          if (!p) { T('website', AAPL_LAYER, TOOLS.fetch, 'failed', 'listing page did not load', u); continue; }
          if (p.hq?.state && !l.hq.state && !l.hq.city) {
            l.hq = { city: p.hq.city, state: p.hq.state, address: p.hq.address };
            T('hq', AAPL_LAYER, TOOLS.fetch, 'found', p.hq.address || `${p.hq.city || ''} ${p.hq.state}`.trim(), u);
          }
          const ph = p.phone ? normalizePhone(p.phone.replace(/\s*(?:x|ext\.?)\s*\d+$/i, ''), 'US') : null;
          if (ph && !l.contacts.business.phones.some((x) => x.e164 === ph.e164)) l.contacts.business.phones.push({ value: p.phone, e164: ph.e164, type: ph.type || null, source: 'aapl', url: u });
          const d = ownDomain(p.website);
          // One loaded listing is enough (pages are slow, ~2 MB); a second URL is tried only when the first failed.
          if (!d) { T('website', AAPL_LAYER, TOOLS.fetch, p.website ? 'rejected' : 'none', p.website ? `listed link ${p.website} is not an own site` : 'listing shows no website', u); break; }
          l.website = p.website; l.domain = d; l.id = d;
          l.discovery.websiteFrom = 'aapl listing';
          l.discoveredFrom.push({ source: 'aapl', url: u, detail: `member listing: website ${d}${p.member ? ', member ' + p.member : ''}` });
          stats.websiteFromListings = (stats.websiteFromListings || 0) + 1;
          T('website', AAPL_LAYER, TOOLS.fetch, 'found', p.website, u);
          break;
        }
      }
    }
    // Dated funded deals (PrivateLenderLink transaction pages) for lenders the deal source did not list in this run.
    const DEALS_LAYER = 'PrivateLenderLink funded deals (profile / name match)';
    if (!dealsIdx) T('activity', DEALS_LAYER, TOOLS.fetch, 'skipped', 'funded-deal source not used in this run');
    else if (l.discoveredFrom.some((d) => d.source === 'pll_deals')) T('activity', DEALS_LAYER, TOOLS.fetch, 'skipped', 'already listed with its funded deals');
    else {
      const idx = await dealsIdx;
      const m = idx?.byFunder?.size ? matchDeals(idx, l) : null;
      if (m) {
        const e = funderEntry(m.deals, { since: idx.since, now: opts.now || new Date() });
        absorbEntry(l, e);
        stats.dealsMatched = (stats.dealsMatched || 0) + 1;
        T('activity', DEALS_LAYER, TOOLS.fetch, 'found', `${m.deals.length} funded deal${m.deals.length > 1 ? 's' : ''} since ${idx.since}, matched by ${m.method}; latest ${e.activityEvidence[0].detail}`, m.deals[0].url);
      } else if (!idx || idx.unavailable) T('activity', DEALS_LAYER, TOOLS.fetch, 'failed', 'transaction sitemap unavailable');
      else T('activity', DEALS_LAYER, TOOLS.fetch, 'none', `no funded deal since ${idx.since} under this name or profile`);
    }
    const DIR = 'Directory website lookup (HardMoneyHome / Lenderly)';
    const RES = 'Website resolver (web search)';
    if (l.website) {
      T('website', DIR, TOOLS.fetch, 'skipped', 'website already known');
      T('website', RES, TOOLS.search, 'skipped', `website already known from ${l.discovery?.websiteFrom || 'a directory'}`); return;
    }
    if (entry.pre || preBlocked(l, thresholds)) {
      T('website', DIR, TOOLS.fetch, 'skipped', 'blocked by name/size first');
      T('website', RES, TOOLS.search, 'skipped', resolveWebsites ? 'blocked by name/size first, no search spent' : 'website search turned off'); return;
    }
    const info = {};
    const r = await resolveWebsite({ company: l.company, aliases: l.discovery?.aliases || [], state: l.hq.state || l.discovery.regionState, city: l.hq.city }, { search: resolveWebsites ? search : null, directory, log, info })
      .catch((e) => { info.error = e.message; return null; });
    const dir = info.directory;
    if (!directory) T('website', DIR, TOOLS.fetch, 'skipped', 'directory lookup turned off');
    else if (dir?.found) T('website', DIR, TOOLS.fetch, 'found', `${dir.found.website} listed for "${dir.found.name}" (${dir.found.method})`, dir.found.url);
    else if (dir?.unavailable) T('website', DIR, TOOLS.fetch, 'skipped', 'no directory pages read yet (sources not run, cache empty)');
    else if (dir?.rejected) T('website', DIR, TOOLS.fetch, 'rejected', dir.rejected, dir.candidates?.[0]?.url || null);
    else if (dir?.failed) T('website', DIR, TOOLS.fetch, 'failed', dir.failed);
    else T('website', DIR, TOOLS.fetch, 'none', 'no directory listing under this name');
    if (r?.method === 'directory') {
      l.website = r.website; l.domain = r.domain; l.id = r.domain;
      l.discovery.websiteFrom = `${r.source} listing (name match)`;
      l.discoveredFrom.push({ source: r.source, url: r.url, detail: `website ${r.domain} from the ${r.source} listing "${r.title}" (${r.detail})`.slice(0, 300) });
      stats.websiteFromDirectory = (stats.websiteFromDirectory || 0) + 1;
      const rec = dir.found;
      if (rec.hq?.state && !l.hq.state && !l.hq.city) { l.hq = { city: rec.hq.city, state: rec.hq.state, address: rec.hq.address }; T('hq', DIR, TOOLS.fetch, 'found', rec.hq.address || `${rec.hq.city || ''} ${rec.hq.state}`.trim(), rec.url); }
      const ph = rec.phone ? normalizePhone(rec.phone, 'US') : null;
      if (ph && !l.contacts.business.phones.some((x) => x.e164 === ph.e164)) l.contacts.business.phones.push({ value: rec.phone, e164: ph.e164, type: ph.type || null, source: rec.source, url: rec.url });
      T('website', RES, TOOLS.search, 'skipped', 'website found in a directory listing, no search spent');
      return;
    }
    if (!resolveWebsites) { T('website', RES, TOOLS.search, 'skipped', 'website search turned off'); return; }
    if (r) {
      l.website = r.website; l.domain = r.domain; l.id = r.domain;
      l.discovery.websiteFrom = `search (${r.method} match)`;
      l.discoveredFrom.push({ source: 'website_search', url: r.url, detail: `website matched by ${r.method}: "${(r.title || '').slice(0, 80)}"` });
      stats.websiteResolved++;
      T('website', RES, TOOLS.search, 'found', `${r.website} (${r.method} matches the name${info.cached ? ', cached' : ''}): "${(r.title || '').slice(0, 80)}"`, r.url);
    } else if (info.error || info.unavailable) T('website', RES, TOOLS.search, 'failed', info.error || 'search helper unavailable');
    else T('website', RES, TOOLS.search, 'none', `no result whose domain or title matches the name${info.cached ? ' (cached)' : ''}`);
  }

  // Preparation (profile match + website search) runs in small parallel windows (the free search helper allows ~4 at once).
  const conc = Math.max(1, opts.resolveConcurrency || 4);
  const preps = new Map();
  const prep = (i) => { if (ranked[i] && !preps.has(i)) preps.set(i, prepare(ranked[i]).catch((e) => log?.(`discover: ${e.message}`))); };
  for (let i = 0; i < ranked.length; i++) {
    const { l } = ranked[i];
    if (shouldStop()) break;
    if (out.filter((x) => !x.blocked).length >= limit) break;
    if (isExcluded(l)) { stats.excluded++; continue; }
    for (let j = i; j < i + conc; j++) prep(j);
    await preps.get(i);
    preps.delete(i);
    // Known from earlier runs once its website is known (id = domain).
    if (isExcluded(l)) { stats.excluded++; continue; }
    if (!l.website) { stats.websiteMissing++; l.notes.push('discover: website not found'); }
    if (l.domain && byDomain.has(l.domain)) {
      const keep = byDomain.get(l.domain);
      const trail = [...(keep.trace || []), ...(l.trace || [])];
      Object.assign(keep, mergeLenders(keep, l));
      keep.trace = trail;
      trace(keep, { stage: 'discover', field: 'website', layer: 'Duplicate check (same website)', tool: TOOLS.rules, result: 'confirmed', detail: `"${l.company}" has the same website ${l.domain}; records merged` });
      keep.discovery = { ...l.discovery, ...keep.discovery, aliases: [...new Set([...(keep.discovery?.aliases || []), l.company, ...(l.discovery?.aliases || [])])] };
      stats.duplicates++;
      continue;
    }
    applyBlocklist(l, { thresholds, traceStage: 'discover' });
    if (l.blocked) stats.blocked[l.blocked] = (stats.blocked[l.blocked] || 0) + 1;
    if (l.domain) byDomain.set(l.domain, l);
    if (l.blocked && !includeBlocked) continue;
    // No website: no site to qualify, no pitch, rarely a contact. Held back; it only fills places left at the end.
    if (!l.website && !l.blocked && opts.preferWebsites !== false) { noSite.push(l); continue; }
    out.push(l);
    if (onLender) await onLender(l);
  }
  const free = limit - out.filter((x) => !x.blocked).length;
  const fill = free > 0 && opts.fillNoWebsite !== false && !shouldStop() ? noSite.slice(0, free) : [];
  for (const l of fill) {
    trace(l, { stage: 'discover', field: 'website', layer: 'Run size (limit)', tool: TOOLS.rules, result: 'none', detail: `kept without a website: only ${limit - free} lenders with a website were found for a limit of ${limit}` });
    out.push(l);
    if (onLender) await onLender(l);
  }
  stats.noWebsiteHeld = noSite.length - fill.length;
  stats.noWebsiteUsed = fill.length;
  stats.returned = out.length;
  stats.fetch = { ...fetcher.stats };
  log?.(`discover: returned ${out.length} lenders (${stats.websiteResolved} websites found by search, ${stats.websiteMissing} without website (${stats.noWebsiteUsed} used to fill the limit, ${stats.noWebsiteHeld} held back), ${stats.sfraMatched} sfranalytics profiles matched, ${stats.excluded} already known, blocked ${JSON.stringify(stats.blocked)})`);
  return out;
}

export { createFetcher } from './fetch.js';
export { resolveWebsite } from './resolveWebsite.js';
