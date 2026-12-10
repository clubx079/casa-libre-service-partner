// Google Business Profile: rating + review count from a Google Maps search (public page, existing
// Playwright scraper in sources/googleMaps.js). A place is accepted only when its name matches the
// lender AND its website domain or phone matches. Otherwise blank (a blank beats a wrong value).
import { scrapeGoogleMaps } from '../../sources/googleMaps.js';
import { normCompany, rootDomainOf } from '../schema.js';
import { cached, politeWait, net } from './cache.js';

const STOP = new Set(['the', 'and', 'of', 'llc', 'inc', 'lending', 'lender', 'lenders', 'loans', 'loan', 'capital', 'funding', 'financial', 'finance', 'group', 'mortgage', 'investments', 'private', 'money', 'company', 'co', 'partners', 'fund']);
const tokens = (s) => normCompany(s).split(' ').filter(Boolean);

/** Pure: 0..1 similarity of two company names (distinctive tokens weigh most). */
export function nameSimilarity(a, b) {
  const ta = tokens(a); const tb = tokens(b);
  if (!ta.length || !tb.length) return 0;
  const ja = ta.join(''); const jb = tb.join('');
  if (ja === jb) return 1;
  const da = ta.filter((t) => !STOP.has(t)); const db = tb.filter((t) => !STOP.has(t));
  const A = new Set(da.length ? da : ta); const B = new Set(db.length ? db : tb);
  let inter = 0;
  for (const t of A) if (B.has(t)) inter += 1;
  const jac = inter / new Set([...A, ...B]).size;
  // "welend" vs "we lend": compare joined strings too.
  const joined = (ja.length >= 5 && jb.includes(ja)) || (jb.length >= 5 && ja.includes(jb)) ? 0.8 : 0;
  return Math.max(jac, joined, inter && inter === Math.min(A.size, B.size) ? 0.6 : 0);
}

const digits = (p) => String(p || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');

/**
 * Pure: pick the place that is this lender. places: scrapeGoogleMaps results.
 * lender needs company, domain; phones: e164/display strings known for the lender.
 */
export function matchGbp(lender, places, phones = []) {
  const domain = rootDomainOf(lender.domain || lender.website);
  const label = domain ? domain.split('.')[0] : '';
  const names = [lender.company, ...(lender.aliases || [])].filter(Boolean);
  const phoneSet = new Set(phones.map(digits).filter((d) => d.length === 10));
  let best = null;
  for (const p of places || []) {
    if (!p?.name) continue;
    const sim = Math.max(0, ...names.map((n) => nameSimilarity(n, p.name)), label.length >= 5 && normCompany(p.name).replace(/ /g, '').includes(label) ? 0.7 : 0);
    const webOk = Boolean(domain && p.website && rootDomainOf(p.website) === domain);
    const phoneOk = Boolean(p.phone && phoneSet.has(digits(p.phone)));
    let conf = null;
    if (webOk && sim >= 0.3) conf = 'website+name';
    else if (phoneOk && sim >= 0.5) conf = 'phone+name';
    if (!conf) continue;
    const rank = (webOk ? 2 : 0) + (phoneOk ? 1 : 0) + sim;
    if (!best || rank > best.rank) best = { rank, conf, p, sim };
  }
  if (!best) return null;
  const { p } = best;
  return {
    name: p.name,
    rating: p.rating ?? null,
    reviews: p.reviews ?? (p.rating == null ? 0 : null),
    url: p.mapsUrl || null,
    category: p.category || null,
    address: p.address || null,
    website: p.website || null,
    phone: p.phone || null,
    match: best.conf,
  };
}

async function searchMaps(query, location, { maxPlaces = 8, onLog } = {}) {
  const places = [];
  await politeWait('google.com/maps', 7000);
  await scrapeGoogleMaps({
    category: query, location, geo: null, tabs: 1,
    shouldStop: () => places.length >= maxPlaces,
    onPlace: async (p) => { places.push(p); },
    onLog,
  });
  return places;
}

/** Find the lender's GBP. Returns signals.gbp or null; cached 30 days (also negative answers). */
export async function findGbp(lender, { phones = [], onLog } = {}) {
  const company = lender.company;
  if (!company) return { gbp: null, evidence: 'no company name to search', query: null };
  const loc = [lender.hq?.city, lender.hq?.state].filter(Boolean).join(', ') || 'United States';
  const key = `${normCompany(company)}|${loc}|${lender.domain || ''}`;
  return cached('gbp', key, 30, async () => {
    if (net.offline) return { gbp: null, evidence: 'offline', query: null, failed: true };
    let places = [];
    try { places = await searchMaps(company, loc, { onLog }); } catch (e) { return { gbp: null, evidence: `maps search failed: ${e.message.split('\n')[0]}`, failed: true }; }
    let gbp = matchGbp(lender, places, phones);
    let query = `${company} in ${loc}`;
    // Second try: name + domain label without location (HQ unknown or wrong city).
    if (!gbp && loc !== 'United States') {
      try { places = places.concat(await searchMaps(company, 'United States', { onLog })); } catch { /* keep first */ }
      gbp = matchGbp(lender, places, phones);
      query += ` / ${company} in United States`;
    }
    const seen = places.slice(0, 6).map((p) => `${p.name}${p.website ? ` (${rootDomainOf(p.website)})` : ''}`).join('; ');
    // Same exact name but another website: the lender may have moved domains (e.g. fbfunding.com -> fbfloans.com).
    const own = rootDomainOf(lender.domain || lender.website);
    const altWebsites = gbp ? [] : [...new Set(places.filter((p) => p.website && rootDomainOf(p.website) !== own && nameSimilarity(company, p.name) === 1)
      .map((p) => rootDomainOf(p.website)))];
    return {
      gbp,
      query,
      altWebsites,
      evidence: gbp
        ? `Google Maps "${query}": matched "${gbp.name}" by ${gbp.match}; ${gbp.rating ?? 'no'} rating, ${gbp.reviews ?? '?'} reviews`
        : `Google Maps "${query}": no listing matched name + website/phone${seen ? ` (saw: ${seen})` : ' (no results)'}`,
    };
  }, (v) => !v.failed);
}
