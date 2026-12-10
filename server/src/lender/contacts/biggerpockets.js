// The owner's own BiggerPockets member profile. Lenders on BiggerPockets often sign their profile with
// "Name / Company / phone / email". Found with the free web search helper (`site:biggerpockets.com "Name"`),
// then the public profile page is read (cached, polite; a refusal means skip). The profile counts only when
// the page names the person AND the lender (company name or domain): a namesake's profile is dropped.
import { cachedFetch } from '../people/cache.js';
import { extractEmails, pageText } from '../../extract.js';
import { companyMatch, domainLabelOf, shortCompany } from '../../enrich/linkedin.js';
import { sameFullName } from '../people/names.js';
import { nameOffsets } from '../people/mentions.js';
import { phonesInText } from './phones.js';

const PROFILE = /^https?:\/\/(www\.)?biggerpockets\.com\/users\/[A-Za-z0-9_-]+\/?$/i;

/** BiggerPockets profile URLs whose result title is the person's name. Exported for tests. */
export function profileResults(results, person) {
  const out = [];
  for (const r of results || []) {
    if (!PROFILE.test(String(r?.url || ''))) continue;
    const titleName = String(r.title || '').split(/\s+[-|–]\s+/)[0].trim();
    if (!sameFullName(titleName, person.name)) continue;
    const u = r.url.replace(/^http:/, 'https:').replace(/\/$/, '');
    if (!out.includes(u)) out.push(u);
  }
  return out;
}

/**
 * Read one profile page. Returns null when it is not this person at this lender, else
 * { url, phones: [{ value, e164, type }], emails: [email] }. Exported for tests.
 */
export function readProfile(html, url, lender, person) {
  const text = pageText(html || '');
  if (!nameOffsets(text, person.name).length) return null;
  const aliases = [...new Set([lender.company, shortCompany(lender.company || '')].filter(Boolean))];
  const domain = String(lender.domain || '').toLowerCase();
  const mentionsLender = companyMatch(text, aliases, domainLabelOf(domain)) >= 0.9 || (domain && text.toLowerCase().includes(domain));
  if (!mentionsLender) return null;
  const emails = extractEmails(html, text).filter((e) => !/biggerpockets\.com$/i.test(e.split('@')[1] || ''));
  return { url, phones: phonesInText(text), emails };
}

/**
 * Find and read the owner's BiggerPockets profile. opts: { search, fetch, offline }.
 * Returns { status: 'found'|'none'|'skipped'|'failed'|'blocked', detail, profile: {url, phones, emails} | null }
 */
export async function findBiggerPocketsProfile(lender, person, opts = {}) {
  if (!person?.name) return { status: 'skipped', detail: 'no decision maker', profile: null };
  if (!opts.search) return { status: 'skipped', detail: 'web search helper not available', profile: null };
  const results = await opts.search(`site:biggerpockets.com "${person.name}"`).catch(() => null);
  if (!results) return { status: 'failed', detail: 'search returned nothing (helper down or throttled)', profile: null };
  const urls = profileResults(results, person).slice(0, 2);
  if (!urls.length) return { status: 'none', detail: `no BiggerPockets profile named ${person.name} in ${results.length} results`, profile: null };
  const fetcher = opts.fetch || cachedFetch;
  let blocked = false;
  for (const url of urls) {
    const r = await fetcher(url, { ns: 'lender-webpages', minIntervalMs: 2000, offline: opts.offline });
    if (r.error === 'refused' || r.status === 403 || r.status === 429) { blocked = true; continue; }
    if (r.status !== 200 || !r.body) continue;
    const profile = readProfile(r.body, r.url || url, lender, person);
    if (profile) return { status: 'found', detail: `profile names ${person.name} and the lender`, profile };
  }
  if (blocked) return { status: 'blocked', detail: 'biggerpockets.com refused the request', profile: null };
  return { status: 'none', detail: `${urls.length} profile(s) named ${person.name}, none mentions the lender`, profile: null };
}
