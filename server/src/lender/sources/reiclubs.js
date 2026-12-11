// Real-estate investor club (REIA) vendor / sponsor pages: /VendorListings.aspx on the clubs that run on the
// "Real Estate Promo" REIA website platform. Each vendor card gives the company, its categories, business
// address, business contact, phone, email and website. Local lenders sponsor these clubs, so the lender cards
// are a list of small lenders that market to investors in that metro. Public pages; robots.txt only blocks
// admin/account paths (checked by the fetcher). A Cloudflare / bot challenge page is skipped and reported.
import * as cheerio from 'cheerio';
import { stateFrom } from './states.js';
import { productsFromText } from './products.js';
import { cleanWebsite, hqFrom } from './directoryUtil.js';
import { domainMatchesName } from './resolveWebsite.js';
import { rootDomainOf } from '../schema.js';

const SOURCE = 'reiclub';

// Clubs whose vendor page was found and loads (checked 2026-12-11). Searched but no VendorListings page found:
// Tampa REIA (WordPress "business members" page), SW Florida REIA, Columbus / Mid-Ohio REIA, New Hampshire REIA;
// Fort Wayne REIA answers 403 to automated requests (not used).
export const REI_CLUBS = [
  { host: 'www.jaxreia.com', name: 'Jacksonville REIA', state: 'FL', metro: 'Jacksonville' },
  { host: 'www.mnreia.com', name: 'Minnesota REIA', state: 'MN', metro: 'Minneapolis-St. Paul' },
  { host: 'www.cincinnatireia.com', name: 'REIA of Greater Cincinnati', state: 'OH', metro: 'Cincinnati' },
  { host: 'www.acreia.org', name: 'Akron Canton REIA', state: 'OH', metro: 'Akron-Canton' },
  { host: 'www.greatlakesreia.com', name: 'Great Lakes REIA', state: 'OH', metro: 'Cleveland' },
  { host: 'www.milwaukeereia.com', name: 'Milwaukee REIA', state: 'WI', metro: 'Milwaukee' },
  { host: 'www.baltimorereia.com', name: 'Baltimore REIA', state: 'MD', metro: 'Baltimore' },
  { host: 'www.reia-nci.org', name: 'REIA of North Central Indiana', state: 'IN', metro: 'South Bend' },
  { host: 'www.hudsonvalleyreia.com', name: 'Hudson Valley REIA', state: 'NY', metro: 'Hudson Valley' },
];

export const vendorListingsUrl = (club) => `https://${club.host}/VendorListings.aspx`;

const clean = (s) => String(s || '').replace(/[\s ]+/g, ' ').trim();

/** Bot-protection interstitial (Cloudflare and similar): never worked around, only reported. */
export const isChallengePage = (html) => /cf-browser-verification|challenge-platform|cf_chl_|<title>\s*(Just a moment|Attention Required)/i.test(String(html || ''));

const LENDER_TAG = /lend|loan|hard money|private money|mortgage/i;
// Sponsorship levels and membership labels say nothing about the business.
const SPONSOR_TAG = /sponsor|vendors?$|partners?$|member|^\d+\s/i;
const FREEMAIL = /^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|mac|aol|proton|protonmail|gmx|zoho|yandex|mail|comcast|att|sbcglobal|bellsouth|verizon|cox|earthlink)\.[a-z.]+$/i;

/** Vendor page -> [{ name, tags, description, hq, contact, phone, email, website, anchor }] */
export function parseVendorListings(html, url) {
  const $ = cheerio.load(html);
  const out = [];
  $('.vendor-listing__vendor').each((_, el) => {
    const v = $(el);
    const name = clean(v.find('.vendor-listing__vendor-title').first().text());
    if (!name) return;
    const tags = v.find('.vendor-listing__vendor-tag').map((_, a) => clean($(a).text())).get().filter(Boolean);
    const addrSpans = v.find('.vendor-listing__vendor-address p span').map((_, s) => clean($(s).text())).get().filter(Boolean);
    // [company, street..., "City, ST 12345"]
    let hq = null;
    const last = addrSpans[addrSpans.length - 1] || '';
    const m = last.match(/^(.+?),\s*([A-Za-z .]+?)\s+(\d{5})(?:-\d{4})?$/);
    if (m && stateFrom(m[2])) hq = hqFrom({ street: addrSpans.slice(1, -1).join(', ') || null, city: m[1], state: stateFrom(m[2]).abbr, zip: m[3] });
    const info = v.find('.vendor-listing__vendor-contact-info li');
    let phone = null; let email = null; let website = null;
    info.each((_, li) => {
      const t = clean($(li).text());
      if ($(li).find('.fa-phone').length && !phone) phone = t;
      else if ($(li).find('.fa-envelope-o, .fa-envelope').length && !email) email = (($(li).find('a[href^="mailto:"]').attr('href') || '').replace(/^mailto:/i, '') || t).trim().toLowerCase();
      else if ($(li).find('.fa-link').length && !website) website = cleanWebsite($(li).find('a').attr('href') || t);
    });
    website ||= cleanWebsite(v.find('a[target="_blank"]').first().attr('href'));
    out.push({
      name,
      tags,
      description: clean(v.find('.medium-7 .row.column, .row.column').first().text()).slice(0, 600) || null,
      hq,
      contact: clean(v.find('.vendor-listing__vendor-business-contact p').first().text()) || null,
      phone,
      email: /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email || '') ? email : null,
      website,
      anchor: v.attr('id') || null,
      url: v.attr('id') ? `${url.split('#')[0]}#${v.attr('id')}` : url,
    });
  });
  return out;
}

/** Lender vendors only: a lending category, or (when only sponsor labels are shown) a lender-like name. */
export function isLenderVendor(v) {
  if (v.tags.some((t) => LENDER_TAG.test(t))) return true;
  if (v.tags.some((t) => !SPONSOR_TAG.test(t))) return false;
  return /\b(lending|lender|loans?|funding|private money|hard money)\b/i.test(v.name);
}

/**
 * The vendor's own website, conservatively: the listed link when its domain spells the name or matches the
 * listed email's domain; else the listed (non-free) email's domain when that spells the name; else none.
 * Returns { website, how } | null.
 */
export function vendorWebsite(v) {
  const emailDomain = v.email ? rootDomainOf(v.email.split('@')[1]) : null;
  const ownEmail = emailDomain && !FREEMAIL.test(emailDomain) ? emailDomain : null;
  if (v.website) {
    const d = rootDomainOf(v.website);
    if (domainMatchesName(d, v.name) || (ownEmail && d === ownEmail)) return { website: v.website, how: 'listed link' };
  }
  if (ownEmail && domainMatchesName(ownEmail, v.name)) return { website: `https://${ownEmail}/`, how: `domain of the listed email ${v.email}` };
  return null;
}

/**
 * Yields raw lender entries from the vendor pages of the clubs in the given states.
 * stats (optional object) collects per-club outcomes: { clubs: [{ club, url, result, lenders }] }.
 */
export async function* discoverReiClubs({ states, fetcher, log, clubs = REI_CLUBS, stats = {} }) {
  const wanted = new Set(states.map((s) => s.abbr));
  stats.clubs = [];
  for (const club of clubs.filter((c) => wanted.has(c.state))) {
    const url = vendorListingsUrl(club);
    const page = await fetcher.get(url, { ttlDays: 14 });
    if (!page) { stats.clubs.push({ club: club.name, url, result: 'failed' }); log?.(`reiclub: ${club.name} vendor page did not load (or robots.txt disallows it)`); continue; }
    if (isChallengePage(page.html)) { stats.clubs.push({ club: club.name, url, result: 'blocked' }); log?.(`reiclub: ${club.name} answered with a bot challenge; skipped`); continue; }
    const lenders = parseVendorListings(page.html, url).filter(isLenderVendor);
    stats.clubs.push({ club: club.name, url, result: 'ok', lenders: lenders.length });
    log?.(`reiclub: ${club.name} → ${lenders.length} lender vendors`);
    for (const v of lenders) {
      const site = vendorWebsite(v);
      yield {
        company: v.name,
        website: site?.website || null,
        phone: v.phone ? { value: v.phone, source: SOURCE, url: v.url } : null,
        email: v.email ? { value: v.email, source: SOURCE, url: v.url } : null,
        hq: v.hq ? { city: v.hq.city, state: v.hq.state, address: v.hq.address } : undefined,
        people: v.contact && /^[A-Z][a-z'.-]+(?: [A-Z][a-zA-Z'.-]*){1,3}$/.test(v.contact)
          ? [{ name: v.contact, title: null, sources: [{ source: SOURCE, url: v.url, detail: `business contact on the ${club.name} vendor list` }] }] : [],
        discoveredFrom: { source: SOURCE, url: v.url, detail: `vendor/sponsor of ${club.name} (${club.metro}, ${club.state})${v.tags.length ? `: ${v.tags.join(', ')}` : ''}${site && site.how !== 'listed link' ? `; website from the ${site.how}` : ''}${v.website && !site ? `; listed link ${v.website} not used (does not match the name)` : ''}`.slice(0, 300) },
        products: productsFromText(`${v.tags.join(' ')} ${v.description || ''}`),
        description: v.description,
        regionState: club.state,
      };
    }
  }
}
