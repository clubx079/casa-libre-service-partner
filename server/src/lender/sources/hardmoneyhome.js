// HardMoneyHome (hardmoneyhome.com): ~1,085 lender profiles listed in sitemap-lenders.xml. Each profile
// (/lenders/view/<slug>) gives the HQ address and phone (schema.org FinancialService), the lender's own
// website ("Visit Website"), loan types and the states served. robots.txt allows the profiles; /listings/
// is disallowed and never requested (the fetcher checks robots.txt on every request anyway).
// The site has no state index we may read, so the whole profile list is read once (cached 30 days) and
// filtered by HQ state; the same index feeds the website lookup for lenders found without a website.
import * as cheerio from 'cheerio';
import { stateFrom } from './states.js';
import { productsFromText } from './products.js';
import { parseSitemap, cleanWebsite, hqFrom } from './directoryUtil.js';

export const HMH_BASE = 'https://www.hardmoneyhome.com';
export const HMH_SITEMAP = `${HMH_BASE}/sitemaps/sitemap-lenders.xml`;
const SOURCE = 'hardmoneyhome';
const PROFILE_TTL_DAYS = 30;
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

export const isHmhProfileUrl = (u) => /^https?:\/\/(www\.)?hardmoneyhome\.com\/lenders\/view\/[a-z0-9-]+\/?$/i.test(String(u || ''));

/** Profile page -> { name, url, website, phone, hq, areasServed, loanTypes, description } | null. */
export function parseHmhProfile(html, url) {
  const $ = cheerio.load(html);
  let ld = null;
  $('script[type="application/ld+json"]').each((_, s) => {
    if (ld) return;
    try {
      const j = JSON.parse($(s).text());
      if (/FinancialService|Organization|LocalBusiness/.test([].concat(j['@type']).join(' '))) ld = j;
    } catch { /* malformed JSON-LD: fall back to the page */ }
  });
  const name = clean(ld?.name) || clean($('header h1').first().text()) || null;
  if (!name) return null;
  const a = ld?.address || {};
  const field = (label) => {
    let v = null;
    $('p').each((_, p) => { if (v == null && new RegExp(`^${label}:`, 'i').test(clean($(p).find('b').first().text()))) v = clean($(p).text()).replace(new RegExp(`^${label}:\\s*`, 'i'), ''); });
    return v;
  };
  const areas = (field('Areas Served') || '').split(/[,;]/).map((x) => stateFrom(x.trim())?.abbr).filter(Boolean);
  const aboutTitle = $('h3').filter((_, h) => /^About /i.test(clean($(h).text()))).first();
  const description = clean(aboutTitle.nextAll('p').filter((_, p) => clean($(p).text()).length > 20).first().text()) || null;
  return {
    name,
    url,
    website: cleanWebsite($('a.web-url').first().attr('href')),
    phone: clean(ld?.telephone) || null,
    hq: hqFrom({ street: a.streetAddress, city: a.addressLocality, state: a.addressRegion, zip: a.postalCode }),
    areasServed: [...new Set(areas)],
    loanTypes: field('Loan Types Offered'),
    description,
  };
}

const indexes = new WeakMap(); // fetcher -> Promise<index>

/**
 * Read every profile in the sitemap (polite, cached) -> { profiles: [...], listed, failed, sitemapUrl }.
 * cacheOnly: use only pages already in the cache (no network); shared per fetcher so discovery and the
 * website lookup read the pages once.
 */
export function loadHmhIndex({ fetcher, log, maxProfiles = 1500, cacheOnly = false } = {}) {
  const key = indexes.get(fetcher);
  if (key && (!key.cacheOnly || cacheOnly)) return key.promise;
  const promise = (async () => {
    const sm = await fetcher.get(HMH_SITEMAP, { ttlDays: 7, cacheOnly });
    if (!sm) { log?.('hardmoneyhome: lender sitemap unavailable'); return { profiles: [], listed: 0, failed: 0, unavailable: true, sitemapUrl: HMH_SITEMAP }; }
    const urls = parseSitemap(sm.html).map((x) => x.url).filter(isHmhProfileUrl);
    const profiles = [];
    let failed = 0;
    for (const u of urls.slice(0, maxProfiles)) {
      const page = await fetcher.get(u, { ttlDays: PROFILE_TTL_DAYS, cacheOnly });
      const p = page ? parseHmhProfile(page.html, u) : null;
      if (p) profiles.push(p); else failed++;
      if (!cacheOnly && profiles.length % 200 === 0 && profiles.length) log?.(`hardmoneyhome: ${profiles.length}/${urls.length} profiles read`);
    }
    log?.(`hardmoneyhome: ${profiles.length} profiles read of ${urls.length} listed${failed ? `, ${failed} not loaded` : ''}${cacheOnly ? ' (cache only)' : ''}`);
    return { profiles, listed: urls.length, failed, sitemapUrl: HMH_SITEMAP };
  })();
  indexes.set(fetcher, { promise, cacheOnly });
  return promise;
}

/** Does a profile belong to the requested states: HQ there, or a small regional lender serving it. */
export function hmhStateMatch(p, wanted, maxServed = 6) {
  if (p.hq?.state && wanted.has(p.hq.state)) return { hq: true, state: p.hq.state };
  const served = (p.areasServed || []).filter((s) => wanted.has(s));
  if (served.length && p.areasServed.length <= maxServed) return { hq: false, state: served[0] };
  return null;
}

/** Raw lender entry from a parsed profile. */
export function hmhEntry(p, match) {
  const where = [p.hq?.city, p.hq?.state].filter(Boolean).join(', ');
  return {
    company: p.name,
    website: p.website,
    sourceProfileUrl: p.url,
    phone: p.phone ? { value: p.phone, source: SOURCE, url: p.url } : null,
    hq: p.hq?.state || p.hq?.city ? { city: p.hq.city, state: p.hq.state, address: p.hq.address } : undefined,
    discoveredFrom: { source: SOURCE, url: p.url, detail: `HardMoneyHome profile${where ? `, HQ ${where}` : ''}${p.areasServed?.length ? `, serves ${p.areasServed.join('/')}` : ''}` },
    products: productsFromText(`${p.loanTypes || ''} ${p.description || ''}`),
    description: p.description,
    regionState: match && !match.hq ? match.state : undefined,
  };
}

/** Yields raw lender entries for lenders headquartered in (or regional lenders serving) the given states. */
export async function* discoverHmh({ states, fetcher, log, maxProfiles = 1500, maxServed = 6 }) {
  const idx = await loadHmhIndex({ fetcher, log, maxProfiles });
  const wanted = new Set(states.map((s) => s.abbr));
  let n = 0;
  for (const p of idx.profiles) {
    const m = hmhStateMatch(p, wanted, maxServed);
    if (!m) continue;
    n++;
    yield hmhEntry(p, m);
  }
  log?.(`hardmoneyhome: ${n} lenders in ${states.length > 5 ? `${states.length} states` : states.map((s) => s.abbr).join('/')}`);
}
