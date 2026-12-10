// AAPL member listing page (aaplonline.com/directory/<slug>/): discovery stores the URL and the member's name;
// the listing itself also has the street address, a phone number and the website. robots.txt allows
// /directory/. The phone is the listing's contact number (filled in by the member): it is used as the owner's
// phone only when the member is the decision maker and the number is not the lender's main line, and then
// only with confidence 'likely'.
import * as cheerio from 'cheerio';
import { cachedFetch } from './cache.js';
import { cleanPersonName, isPersonName } from './names.js';

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const LISTING = /^https?:\/\/(www\.)?aaplonline\.com\/directory\/[^/?#]+\/?$/i;

/** AAPL listing URLs of a lender (discoveredFrom + discovery.sourceProfiles). */
export function aaplListingUrls(lender) {
  const urls = [
    ...(lender.discoveredFrom || []).filter((d) => d?.source === 'aapl').map((d) => d.url),
    ...(lender.discovery?.sourceProfiles || []),
  ].filter((u) => LISTING.test(String(u || '')));
  return [...new Set(urls.map((u) => u.replace(/\/?$/, '/')))];
}

/** Parse one listing page. Exported for tests. */
export function parseAaplListing(html, url = null) {
  const $ = cheerio.load(html);
  const box = $('.acadp-listing').first();
  if (!box.length) return null;
  const field = (label) => {
    let v = null;
    box.find('li.list-group-item').each((_, li) => {
      if (new RegExp(`^${label}$`, 'i').test(clean($(li).find('.text-primary').first().text()))) v = clean($(li).find('.text-muted').first().text());
    });
    return v;
  };
  const memberRaw = field('Member Name');
  const member = memberRaw ? cleanPersonName(memberRaw) : null;
  const website = box.find('.acadp-website a').first().attr('href') || null;
  return {
    url,
    company: clean(box.find('h1').first().text()) || null,
    member: member && isPersonName(member) ? member : null,
    serviceArea: (field('Service Area') || '').split(/\s+/).filter((s) => /^[A-Z]{2}$/.test(s)),
    street: clean(box.find('.acadp-street-address').first().text()) || null,
    city: clean(box.find('.acadp-city-address').first().text()) || null,
    state: clean(box.find('.acadp-state-address').first().text()).toUpperCase() || null,
    zip: clean(box.find('.acadp-state-zipcode').first().text()) || null,
    phone: clean(box.find('.acadp-phone-number').first().text()) || null,
    website,
  };
}

const rootOf = (u) => { try { return new URL(/^https?:/i.test(u) ? u : `https://${u}`).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; } };

/**
 * Read the lender's AAPL listing(s). A listing whose website points at another domain is ignored.
 * opts: { fetch, offline }. Returns the first matching parsed listing, or null.
 */
export async function findAaplListing(lender, opts = {}) {
  const fetcher = opts.fetch || cachedFetch;
  for (const url of aaplListingUrls(lender).slice(0, 2)) {
    const r = await fetcher(url, { ns: 'lender-aapl', minIntervalMs: 2500, maxAgeDays: 60, offline: opts.offline });
    if (r.status !== 200 || !r.body) continue;
    const d = parseAaplListing(r.body, r.url || url);
    if (!d) continue;
    const site = rootOf(d.website || '');
    if (site && lender.domain && site !== String(lender.domain).replace(/^www\./, '').toLowerCase()) continue;
    return d;
  }
  return null;
}
