// Third-party pages that name a known leader together with the company (press releases, podcasts, interviews,
// BiggerPockets, local news), read from the free web search helper's results (title + snippet only; the
// result pages are not fetched). They confirm a person the lender's site / a register / a filing already
// names; they never add a new person or a title ("a blank beats a wrong value").
//   - ordinary pages            -> source 'search_mention'        (family 'search')
//   - state-register mirrors    -> source 'state_register_search' (family 'register'; bizapedia, opencorporates...)
// People-data vendors (ZoomInfo, RocketReach, Apollo...), people-search / background-check sites, email-format
// sites and social networks are ignored.
// LinkedIn /in/ results are handed back for the strict LinkedIn judge; addresses on the lender's domain
// seen in snippets are handed back for the contacts stage.
import { companyMatch, domainLabelOf, shortCompany } from '../../enrich/linkedin.js';
import { nameParts, normToken, sameFirstName } from './names.js';

export const VENDOR = /(^|\.)(zoominfo|rocketreach|apollo|signalhire|contactout|lusha|leadiq|cognism|seamless|hunter|voilanorbert|snov|uplead|kaspr|clearbit|adapt|emailformat|email-format|prospeo|findthatlead|lead411|salesintel|datanyze|getemail|aeroleads|dnb|buzzfile|pitchbook|owler|zoominfo|spokeo|whitepages|beenverified|truepeoplesearch|fastpeoplesearch|radaris|peoplefinders|nuwber|intelius|mylife|thatsthem|clustrmaps|idcrawl|contactsout|leadgenius|wiza|swordfish|skrapp|anymailfinder|emailhippo|tomba|rocketreach|crustdata|theorg|craft|cbinsights|globaldatabase|kompass|bloomberg|elementix|zabasearch|peoplesearchnow|usphonebook|smartbackgroundchecks|cyberbackgroundchecks|advancedbackgroundchecks|peekyou|instantcheckmate|truthfinder|ussearch|publicrecordsnow|familytreenow|searchpeoplefree|411|addresses|neighbor.report|officialusa|locatefamily|veripages|backgroundcheck|peoplelooker|privateeye|checkpeople)\.[a-z.]+$/i;
export const SOCIAL = /(^|\.)(facebook|instagram|twitter|x|tiktok|youtube|pinterest|reddit|threads|linktr)\.(com|ee)$/i;
// Same origin as a family we already read directly (counting them again would fake independence).
const ALREADY_READ = /(^|\.)(aaplonline\.com|sec\.gov|bizprofile\.net|sunbiz\.org|nmlsconsumeraccess\.org)$/i;
const REGISTER_MIRROR = /(^|\.)(bizapedia\.com|opencorporates\.com|corporationwiki\.com|opengovus\.com|bisprofiles\.com|companiesbio\.com|floridaopencorporates\.com|txcompanies\.com|texascompanies\.org|allbiz\.com)$/i;
const FORMER = /\b(former(ly)?|ex-|previously|retired|late|passed away|obituary)\b/i;

const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; } };

/**
 * ddgs/Bing sometimes glue several result titles into one ("Alan Lane - LinkedInPrivate Real Estate ...").
 * Keep only the first title: cut at the first place where a word runs straight into a capitalised word.
 */
export function firstTitle(title) {
  const t = String(title || '').replace(/\s+/g, ' ').trim();
  // Words that are camel-case on purpose (same length when masked, so offsets stay valid).
  const masked = t.replace(/LinkedIn|YouTube|TikTok|BiggerPockets|\b(Mc|Mac|De|La|Le|Di|Van|Von|O')(?=[A-Z])/g, (w) => w.toLowerCase());
  const m = masked.slice(20).search(/(\.\.\.|…|[a-z0-9)])(?=[A-Z][a-z])/);
  return m >= 0 ? t.slice(0, 20 + m + 1).replace(/\.\.$/, '').trim() : t;
}

/** Character offsets where `name` (first or nickname + optional middle + last) occurs in `text`. */
export function nameOffsets(text, name) {
  const { first, last } = nameParts(name);
  if (!first || !last) return [];
  const words = [...String(text || '').matchAll(/[A-Za-zÀ-ÿ'’.-]+/g)].map((m) => ({ w: normToken(m[0]), at: m.index, end: m.index + m[0].length }));
  const l = normToken(last); const out = [];
  for (let i = 1; i < words.length; i++) {
    if (words[i].w !== l) continue;
    for (let j = i - 1; j >= Math.max(0, i - 3); j--) {
      if (sameFirstName(words[j].w, first)) { out.push({ start: words[j].at, end: words[i].end }); break; }
      if (words[j].w.length > 2 && j < i - 1) break; // only initials / one middle name between first and last
    }
  }
  return out;
}

/**
 * Does `text` name this person next to the company (within `reach` characters)?
 * Returns the quote (the window) or null.
 */
export function mentionQuote(text, name, ctx, reach = 70) {
  const t = String(text || '').replace(/\s+/g, ' ');
  for (const o of nameOffsets(t, name)) {
    const win = t.slice(Math.max(0, o.start - reach), Math.min(t.length, o.end + reach));
    if (FORMER.test(t.slice(Math.max(0, o.start - 25), o.end + 25))) continue;
    if (companyMatch(win, ctx.aliases, ctx.label) >= 0.9) return win.trim();
  }
  return null;
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** Judge one result set. Exported for tests. */
export function judgeMentionResults(results, { names, aliases, domain }) {
  const ctx = { aliases, label: domainLabelOf(domain) };
  const own = String(domain || '').replace(/^www\./, '').toLowerCase();
  const out = { mentions: [], linkedinResults: [], emails: [] };
  for (const r of results || []) {
    if (!/^https?:\/\//i.test(r?.url || '')) continue; // click-tracking links carry no source URL
    const host = hostOf(r.url);
    if (!host) continue;
    const segments = [firstTitle(r.title), String(r.snippet || '')];
    const isOwn = own && (host === own || host.endsWith('.' + own));
    // Lender-domain addresses printed in the snippet. A LinkedIn / Facebook post counts (public, and never
    // fetched); people-data vendors and email-format sites do not (their addresses are guesses).
    if (!isOwn && !VENDOR.test(host)) {
      for (const seg of [r.title, r.snippet]) {
        for (const e of String(seg || '').match(EMAIL_RE) || []) {
          const v = e.toLowerCase().replace(/[.,;]+$/, '');
          if (own && v.endsWith('@' + own) && !v.includes('*') && !out.emails.some((x) => x.value === v)) out.emails.push({ value: v, url: r.url });
        }
      }
    }
    if (/(^|\.)linkedin\.com$/.test(host)) { out.linkedinResults.push(r); continue; }
    if (isOwn) continue; // the lender's own site is the website family
    if (VENDOR.test(host) || SOCIAL.test(host) || ALREADY_READ.test(host)) continue;
    for (const name of names) {
      const quote = segments.map((s) => mentionQuote(s, name, ctx)).find(Boolean);
      if (!quote) continue;
      const source = REGISTER_MIRROR.test(host) ? 'state_register_search' : 'search_mention';
      if (!out.mentions.some((m) => m.name === name && m.url === r.url)) out.mentions.push({ name, url: r.url, source, quote: quote.slice(0, 200), host });
    }
  }
  return out;
}

/**
 * Search the web for each known leader together with the company.
 * opts: { search, names: [full name] (max 2 used), aliases }
 * Returns { mentions: [{ name, url, source, quote, host }], linkedinResults, emails: [{ value, url }], notes }
 */
export async function findMentions(lender, opts = {}) {
  const res = { mentions: [], linkedinResults: [], emails: [], notes: [] };
  if (!opts.search) return res;
  const aliases = [...new Set([lender.company, ...(opts.aliases || [])].filter(Boolean))];
  const company = shortCompany(aliases[0] || '');
  if (!company || company.length < 4) return res;
  let failed = 0;
  for (const name of (opts.names || []).slice(0, 2)) {
    const results = await opts.search(`"${name}" "${company}"`);
    if (!results) { failed += 1; continue; }
    const j = judgeMentionResults(results, { names: [name], aliases, domain: lender.domain });
    for (const m of j.mentions) if (!res.mentions.some((x) => x.name === m.name && x.url === m.url)) res.mentions.push(m);
    res.linkedinResults.push(...j.linkedinResults);
    for (const e of j.emails) if (!res.emails.some((x) => x.value === e.value)) res.emails.push(e);
  }
  if (failed) res.notes.push(`mentions: ${failed} search(es) returned nothing (engine throttled?)`);
  return res;
}
