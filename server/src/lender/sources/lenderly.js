// Lenderly (lenderly.co): ~90 curated private / hard money lender profiles listed in lenders-sitemap.xml.
// Each profile (/lender/<slug>/) gives the lender's own website ("View Website" / schema.org Organization url),
// the key states served and, in the disclosures text, where the company is headquartered.
// robots.txt allows everything. Small list: read whole (cached 30 days), filtered by HQ / served state.
import * as cheerio from 'cheerio';
import { readPages } from './pageMemo.js';
import { stateFrom } from './states.js';
import { productsFromText } from './products.js';
import { parseSitemap, cleanWebsite } from './directoryUtil.js';

export const LENDERLY_BASE = 'https://lenderly.co';
export const LENDERLY_SITEMAP = `${LENDERLY_BASE}/lenders-sitemap.xml`;
const SOURCE = 'lenderly';
const PROFILE_TTL_DAYS = 30;
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

export const isLenderlyProfileUrl = (u) => /^https?:\/\/(www\.)?lenderly\.co\/lender\/[a-z0-9-]+\/?$/i.test(String(u || ''));

const STATE_WORDS = '(?:[A-Z][a-z]+)(?: [A-Z][a-z]+)?';

/** "headquartered in Fort Lauderdale, Florida" / "based in Austin, TX" -> { city, state } */
export function hqFromText(text) {
  const t = clean(text);
  const re = new RegExp(`(?:headquartered|based|located)(?: out of| in)\\s+([A-Z][A-Za-z.' -]{1,40}?),\\s*(${STATE_WORDS}|[A-Z]{2})\\b`);
  const m = t.match(re);
  if (!m) return null;
  const st = stateFrom(m[2]) || stateFrom(m[2].split(' ')[0]);
  if (!st) return null;
  return { city: m[1].trim(), state: st.abbr };
}

/** Profile page -> { name, aliases, url, website, hq, statesServed, programs, description } | null. */
export function parseLenderlyProfile(html, url) {
  const $ = cheerio.load(html);
  let org = null;
  $('script[type="application/ld+json"]').each((_, s) => {
    if (org) return;
    try { const j = JSON.parse($(s).text()); if ([].concat(j['@type']).includes('Organization') && j.url && !/lenderly\.co/.test(j.url)) org = j; } catch { /* skip */ }
  });
  const title = clean($('h1').first().text()) || clean(org?.name);
  if (!title) return null;
  const name = clean(title.split(/:| \| | – | - /)[0]);
  let website = null;
  $('a').each((_, a) => { if (!website && /^view website$/i.test(clean($(a).text()))) website = cleanWebsite($(a).attr('href')); });
  website ||= cleanWebsite(org?.url);
  const facts = {};
  $('.lp3-fact').each((_, f) => { facts[clean($(f).find('dt').text()).toLowerCase()] = $(f).find('dd'); });
  const statesServed = facts['key states served']
    ? facts['key states served'].find('a').map((_, a) => stateFrom(clean($(a).text()))?.abbr).get().filter(Boolean)
    : [];
  const programs = facts['loan programs'] ? clean(facts['loan programs'].text()) : null;
  const legalHead = $('h2').filter((_, h) => /legal|disclosure/i.test($(h).text())).first();
  const legal = clean(legalHead.closest('.elementor-element').nextAll('.elementor-element').first().text());
  const bodyText = clean($('main, body').first().text());
  const hq = hqFromText(legal) || hqFromText(bodyText);
  const alias = (legal.match(/operating as ([A-Z][A-Za-z0-9&.,' -]{2,60}?)(?:,? (?:is|a)\b)/) || [])[1];
  const description = clean($('meta[name="description"]').attr('content')) || null;
  return {
    name,
    aliases: alias ? [clean(alias.replace(/,$/, ''))] : [],
    url,
    website,
    hq: hq ? { city: hq.city, state: hq.state, address: null } : { city: null, state: null, address: null },
    statesServed: [...new Set(statesServed)],
    programs,
    description,
    hqText: hq ? legal.slice(0, 300) : null,
  };
}

const indexes = new WeakMap();

/** Read every Lenderly profile (polite, cached) -> { profiles, listed, failed }. Shared per fetcher. */
export function loadLenderlyIndex({ fetcher, log, cacheOnly = false } = {}) {
  const prev = indexes.get(fetcher);
  if (prev && (!prev.cacheOnly || cacheOnly)) return prev.promise;
  const promise = (async () => {
    const sm = await fetcher.get(LENDERLY_SITEMAP, { ttlDays: 7, cacheOnly });
    if (!sm) { log?.('lenderly: lender sitemap unavailable'); return { profiles: [], listed: 0, failed: 0, unavailable: true }; }
    const urls = parseSitemap(sm.html).map((x) => x.url).filter(isLenderlyProfileUrl);
    const read = await readPages({ urls, name: 'lenderly', fetcher, parse: parseLenderlyProfile, ttlDays: PROFILE_TTL_DAYS, cacheOnly, log, label: 'profiles' });
    const profiles = read.filter(Boolean);
    const failed = read.length - profiles.length;
    log?.(`lenderly: ${profiles.length} profiles read of ${urls.length} listed${cacheOnly ? ' (cache only)' : ''}`);
    return { profiles, listed: urls.length, failed };
  })();
  indexes.set(fetcher, { promise, cacheOnly });
  return promise;
}

export function lenderlyEntry(p, regionState) {
  const where = [p.hq?.city, p.hq?.state].filter(Boolean).join(', ');
  return {
    company: p.name,
    aliases: p.aliases,
    website: p.website,
    sourceProfileUrl: p.url,
    hq: p.hq?.state ? p.hq : undefined,
    discoveredFrom: { source: SOURCE, url: p.url, detail: `Lenderly profile${where ? `, HQ ${where}` : ''}${p.statesServed?.length ? `, serves ${p.statesServed.join('/')}` : ''}` },
    products: productsFromText(`${p.programs || ''} ${p.description || ''}`),
    description: p.description,
    regionState: regionState || undefined,
  };
}

/** Yields raw lender entries for lenders headquartered in (or serving a few states including) the given states. */
export async function* discoverLenderly({ states, fetcher, log, maxServed = 6 }) {
  const idx = await loadLenderlyIndex({ fetcher, log });
  const wanted = new Set(states.map((s) => s.abbr));
  for (const p of idx.profiles) {
    if (p.hq?.state && wanted.has(p.hq.state)) { yield lenderlyEntry(p, null); continue; }
    const served = p.statesServed.filter((s) => wanted.has(s));
    if (served.length && p.statesServed.length <= maxServed) yield lenderlyEntry(p, served[0]);
  }
}
