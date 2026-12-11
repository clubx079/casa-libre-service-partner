// Website lookup in lender directories that list each lender's own website and HQ (HardMoneyHome, Lenderly).
// Used by resolveWebsite() for lenders that arrive without a website (e.g. SFR Analytics deed records give only a
// name). Conservative: a wrong website is worse than none, so a listing is accepted only when the names match
// AND the location agrees (or the domain itself spells the name); several different sites for one name = none.
import { normCompany, rootDomainOf } from '../schema.js';
import { NON_OWNED_HOSTS } from '../../extract.js';
import { loadHmhIndex } from './hardmoneyhome.js';
import { loadLenderlyIndex } from './lenderly.js';
import { domainMatchesName, isOwnSiteCandidate } from './resolveWebsite.js';
import { STATES } from './states.js';

const GENERIC = /^(capital|lending|lender|lenders|loans?|financial|finance|funding|fundings|funds?|mortgage|investments?|investors|partners|services|solutions|group|company|holdings|private|money|hard|real estate|realty|equity|credit|ventures|enterprises|usa|us|of|and|the)$/;

// Place names and common words: a core made only of these ("texas", "first national") names no one company.
const PLAIN_WORDS = new Set([...STATES.flatMap((s) => s.name.toLowerCase().split(' ')), 'american', 'america', 'national', 'first', 'united', 'premier', 'global',
  'east', 'west', 'north', 'south', 'coast', 'coastal', 'pacific', 'atlantic', 'southern', 'northern', 'eastern', 'western', 'midwest', 'city', 'bay', 'valley',
  'metro', 'county', 'state', 'states', 'direct', 'quick', 'fast', 'best', 'home', 'homes', 'property', 'properties', 'investor', 'trust', 'secure', 'smart']);

/** Comparable name: lowercase, no legal suffix / punctuation / parentheses / leading "the". */
export const dirKey = (name) => normCompany(String(name || '').replace(/\(.*?\)/g, ' ')).replace(/^the /, '').replace(/\s+/g, ' ').trim();

/** The name without trailing generic words ("easy street capital" -> "easy street"); null if nothing distinctive is left. */
export function dirCore(key) {
  const words = String(key || '').split(' ').filter(Boolean);
  while (words.length > 1 && GENERIC.test(words[words.length - 1])) words.pop();
  if (!words.length || words.every((w) => GENERIC.test(w) || PLAIN_WORDS.has(w))) return null;
  const core = words.join(' ');
  return core.replace(/ /g, '').length >= 5 ? core : null;
}

/** Directory profile -> lookup record (only listings that name an own website). */
export function toRecord(p, source) {
  if (!p?.website || !isOwnSiteCandidate(p.website)) return null;
  const domain = rootDomainOf(p.website);
  if (!domain || NON_OWNED_HOSTS.test(domain)) return null;
  const names = [p.name, ...(p.aliases || [])].filter(Boolean);
  return {
    source, url: p.url, name: p.name, website: p.website, domain,
    keys: [...new Set(names.map(dirKey).filter(Boolean))],
    cores: [...new Set(names.map((n) => dirCore(dirKey(n))).filter(Boolean))],
    state: p.hq?.state || null,
    city: p.hq?.city ? p.hq.city.toLowerCase() : null,
    hq: p.hq?.state || p.hq?.city ? { city: p.hq.city || null, state: p.hq.state || null, address: p.hq.address || null } : null,
    phone: p.phone || null,
    served: p.areasServed || p.statesServed || [],
  };
}

/**
 * Pure matcher. query { company, aliases, state, city } -> { found: record & { method } } | { rejected: reason, candidates } | { none: true }.
 * Rules (all need an own-site domain on the listing):
 *  - same full name + HQ in the same state (city or domain agreeing makes it stronger, not required);
 *  - same full name, no location to compare, and the domain spells the name;
 *  - same core name (generic words dropped) + HQ in the same state + (same city or the domain spells the name).
 * A listing whose HQ is in another state (and does not serve the lender's state) is rejected.
 */
export function matchDirectory(records, { company, aliases = [], state = null, city = null } = {}) {
  const names = [company, ...aliases].filter(Boolean);
  const keys = new Set(names.map(dirKey).filter(Boolean));
  const cores = new Set(names.map((n) => dirCore(dirKey(n))).filter(Boolean));
  if (!keys.size) return { none: true };
  const cityL = city ? String(city).toLowerCase() : null;
  const hits = [];
  const rejected = [];
  for (const r of records) {
    const exact = r.keys.some((k) => keys.has(k));
    const core = !exact && r.cores.some((c) => cores.has(c));
    if (!exact && !core) continue;
    const spells = names.some((n) => domainMatchesName(r.domain, n));
    const sameState = Boolean(state && r.state && r.state === state);
    const sameCity = Boolean(sameState && cityL && r.city && r.city === cityL);
    const conflict = Boolean(state && r.state && r.state !== state && !r.served.includes(state));
    if (conflict) { rejected.push({ r, why: `${r.name} (${r.source}) is based in ${r.state}, not ${state}` }); continue; }
    if (exact && sameState) hits.push({ ...r, method: `same name, HQ in ${state}${sameCity ? ` (${r.city})` : ''}${spells ? ', domain spells the name' : ''}` });
    else if (exact && spells) hits.push({ ...r, method: `same name, domain spells the name${state && r.state ? '' : ' (no location to compare)'}` });
    else if (core && sameState && (sameCity || spells)) hits.push({ ...r, method: `same core name, HQ in ${state}${sameCity ? ` (${r.city})` : ''}${spells ? ', domain spells the name' : ''}` });
    else rejected.push({ r, why: `${r.name} (${r.source}) matches the name only ${exact ? '' : 'loosely '}and nothing confirms it (${r.state ? `HQ ${r.state}` : 'no HQ listed'}, ${r.domain})` });
  }
  const domains = [...new Set(hits.map((h) => h.domain))];
  if (domains.length === 1) return { found: hits.sort((a, b) => (a.source === 'lenderly') - (b.source === 'lenderly'))[0], others: hits.length - 1 };
  if (domains.length > 1) return { rejected: `several listings with different websites (${domains.join(', ')})`, candidates: hits };
  if (rejected.length) return { rejected: rejected[0].why, candidates: rejected.map((x) => x.r) };
  return { none: true };
}

/**
 * createDirectoryLookup({ fetcher, log, sources, cacheOnly }) -> { lookup(query) -> Promise<result>, info() }
 * cacheOnly (default true): read only directory pages already cached (no network in the lookup itself; the
 * discovery sources fill the cache). Results are matchDirectory() results plus { unavailable } when no index.
 */
export function createDirectoryLookup({ fetcher, log, sources = ['hardmoneyhome', 'lenderly'], cacheOnly = true } = {}) {
  let recordsP = null;
  const meta = { profiles: 0, records: 0, bySource: {} };
  const load = () => (recordsP ||= (async () => {
    const out = [];
    const loaders = { hardmoneyhome: () => loadHmhIndex({ fetcher, log, cacheOnly }), lenderly: () => loadLenderlyIndex({ fetcher, log, cacheOnly }) };
    for (const s of sources) {
      const idx = await loaders[s]?.().catch(() => null);
      const recs = (idx?.profiles || []).map((p) => toRecord(p, s)).filter(Boolean);
      meta.bySource[s] = { profiles: idx?.profiles?.length || 0, records: recs.length };
      meta.profiles += idx?.profiles?.length || 0;
      out.push(...recs);
    }
    meta.records = out.length;
    return out;
  })());
  return {
    async lookup(query) {
      const records = await load();
      if (!records.length) return { unavailable: true };
      return matchDirectory(records, query);
    },
    info: () => ({ ...meta, sources }),
  };
}
