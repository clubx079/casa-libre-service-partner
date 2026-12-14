// Addresses on the lender's domain published on other web pages (press releases, podcast show notes, lender
// directories, interviews, chamber listings), found with the free web search helper: `"@domain"` and
// `"Owner Name" "@domain"`. Every address keeps the page it was printed on. People-data vendors and
// email-format sites are ignored (their addresses are pattern guesses), so are social networks and LinkedIn
// (never fetched). A few result pages are opened (cached, polite) to read the address and a phone printed
// next to the owner's name; pages that refuse us are skipped.
import { cachedFetch } from '../people/cache.js';
import { extractEmails, pageText } from '../../extract.js';
import { VENDOR, SOCIAL } from '../people/mentions.js';
import { phoneNearName } from './phones.js';
import { lenderCountry } from '../schema.js';

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; } };
const onDomain = (e, domain) => { const d = String(e).split('@')[1] || ''; return d === domain || d.endsWith('.' + domain); };
// Result pages we never open: LinkedIn (rule), social networks, vendors, search engines, files we cannot read.
const NO_OPEN = /(^|\.)(linkedin\.com|google\.[a-z.]+|bing\.com|duckduckgo\.com|yahoo\.com|bbb\.org|yelp\.com)$/i;

/**
 * Lender-domain emails in search-result titles/snippets: [{ value, url }]. Exported for tests.
 * A LinkedIn / Facebook post snippet counts (the address is printed on that public post; the post itself is
 * never fetched); people-data vendors and email-format sites do not (their addresses are guesses).
 */
export function snippetEmails(results, domain) {
  const out = [];
  for (const r of results || []) {
    const host = hostOf(r?.url);
    if (!host || !/^https?:\/\//i.test(r.url) || VENDOR.test(host)) continue;
    for (const seg of [r.title, r.snippet]) {
      for (const m of String(seg || '').match(EMAIL_RE) || []) {
        const v = m.toLowerCase().replace(/^[^a-z0-9]+|[.,;:]+$/g, '');
        if (!v.includes('*') && onDomain(v, domain) && !out.some((x) => x.value === v)) out.push({ value: v, url: r.url });
      }
    }
  }
  return out;
}

/** Result pages worth opening (third-party, not vendor/social/LinkedIn), in result order. Exported for tests. */
export function pagesToOpen(results, domain, max = 3) {
  const out = [];
  for (const r of results || []) {
    const host = hostOf(r?.url);
    if (!host || !/^https?:\/\//i.test(r.url)) continue;
    if (host === domain || host.endsWith('.' + domain)) continue; // the lender's own site is read directly
    if (VENDOR.test(host) || SOCIAL.test(host) || NO_OPEN.test(host) || /\.(pdf|docx?|xlsx?)(\?|$)/i.test(r.url)) continue;
    if (!out.includes(r.url)) out.push(r.url);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Search the web for addresses on the lender's domain.
 * opts: { search, fetch, offline, maxOpen }
 * Returns { emails: [{ value, url, kind:'web', how:'snippet'|'page' }], phone: { value, e164, type, url } | null,
 *           queries: [{ q, n }], opened: [{ url, status }], status: 'ok'|'none'|'failed'|'skipped', detail }
 */
export async function searchDomainEmails(lender, person, opts = {}) {
  const domain = String(lender.domain || '').replace(/^www\./, '').toLowerCase();
  const country = lenderCountry(lender);
  const res = { emails: [], phone: null, queries: [], opened: [], status: 'none', detail: null };
  if (!domain) { res.status = 'skipped'; res.detail = 'no domain'; return res; }
  if (!opts.search) { res.status = 'skipped'; res.detail = 'web search helper not available'; return res; }
  const queries = [`"@${domain}"`];
  if (person?.name) queries.push(`"${person.name}" "@${domain}"`);
  const all = [];
  for (const q of queries) {
    const r = await opts.search(q).catch(() => null);
    res.queries.push({ q, n: r ? r.length : null });
    if (r) all.push(...r);
  }
  if (res.queries.every((q) => q.n == null)) { res.status = 'failed'; res.detail = 'search returned nothing (helper down or throttled)'; return res; }
  for (const e of snippetEmails(all, domain)) res.emails.push({ ...e, kind: 'web', how: 'snippet' });
  if (person?.name) {
    for (const r of all) {
      const p = phoneNearName(`${r.title || ''} ${r.snippet || ''}`, person.name, 45, country);
      const host = hostOf(r.url);
      if (p && host && !VENDOR.test(host) && !SOCIAL.test(host) && !/linkedin\.com$/.test(host)) { res.phone = { ...p, url: r.url }; break; }
    }
  }
  const fetcher = opts.fetch || cachedFetch;
  for (const url of pagesToOpen(all, domain, opts.maxOpen ?? 3)) {
    const r = await fetcher(url, { ns: 'lender-webpages', minIntervalMs: 1500, offline: opts.offline });
    res.opened.push({ url, status: r.error === 'refused' ? 'blocked' : r.status });
    if (r.status !== 200 || !r.body) continue;
    const text = pageText(r.body);
    for (const v of extractEmails(r.body, text)) {
      if (onDomain(v, domain) && !res.emails.some((x) => x.value === v)) res.emails.push({ value: v, url: r.url || url, kind: 'web', how: 'page' });
    }
    if (!res.phone && person?.name) { const p = phoneNearName(text, person.name, 45, country); if (p) res.phone = { ...p, url: r.url || url }; }
  }
  res.status = res.emails.length || res.phone ? 'ok' : 'none';
  res.detail = `${res.queries.map((q) => `${q.q}: ${q.n == null ? 'search failed' : `${q.n} results`}`).join('; ')}; opened ${res.opened.length} pages`;
  return res;
}
