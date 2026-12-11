// Business phones (fax numbers dropped) and the owner's direct line (from their own team card, a
// "call John at ..." sentence, or a vCard on the team page).
import * as cheerio from 'cheerio';
import { findPhoneNumbersInText, parsePhoneNumberFromString } from 'libphonenumber-js/max';
import { nameParts, sameFullName } from '../people/names.js';
import { nameOffsets } from '../people/mentions.js';
import { pageText } from '../../extract.js';

// Phone type: a US number does not say whether it is a cell, so only the page's own label makes it 'mobile'
// ("Cell:", "Text us at", vCard TYPE=CELL). Toll-free is part of the number itself. Everything else is 'unknown'.
const MOBILE_LABEL = /\b(cell(ular)?( phone)?|mobile|text(ing)?( us| me)?|sms)\b/i;

export function toPhone(raw, country = 'US', label = '') {
  const p = parsePhoneNumberFromString(String(raw || ''), country);
  if (!p || !p.isValid()) return null;
  const type = p.getType() === 'TOLL_FREE' ? 'toll_free' : MOBILE_LABEL.test(label || '') ? 'mobile' : 'unknown';
  return { value: p.formatNational(), e164: p.number, type };
}

const FAX_BEFORE = /(fax|facsimile|\bf\s*[:.)]|\bfx\b)[\s:.#-]*$/i;
// Numbers that belong to someone else: the web agency in the footer credit, regulators and hotlines.
// The label must sit right before the number (no other number in between).
const OTHER_BEFORE = /\b(web\s*site|web design|designed|developed|built|powered|hosted|marketing|seo)\s+by\b[^\n\d]{0,50}$|\b(nmls consumer access|consumer (complaint|assistance)|complaints?|hotline|department of|division of|commissioner|regulator|attorney general|tty|relay service|suicide|crisis)\b[^\n\d]{0,40}$/i;
const MOBILE_BEFORE = /\b(cell(ular)?( phone)?|mobile|text(ing)?( us| me)?( at)?|sms)\b[^\d\n]{0,12}$/i;
const MOBILE_AFTER = /^\s*[([–-]\s*(cell|mobile|call or text|text)\b/i;

// "(801)" and "210-0144" in separate elements end up on separate lines of the page text: join them.
const joinSplit = (t) => String(t || '').replace(/(\(?\b\d{3}\)?)[ \t.-]*\n\s*(\d{3})[ \t.-]*(?:\n\s*)?(\d{4})\b/g, '$1 $2-$3');

/** Phone numbers in a text with fax numbers and other companies' numbers removed. Exported for tests. */
export function phonesInText(text, country = 'US') {
  const t = joinSplit(text);
  const out = [];
  for (const m of findPhoneNumbersInText(t, { defaultCountry: country, v2: true })) {
    if (!m.number?.isValid()) continue;
    const before = t.slice(Math.max(0, m.startsAt - 14), m.startsAt);
    if (FAX_BEFORE.test(before)) continue;
    if (OTHER_BEFORE.test(t.slice(Math.max(0, m.startsAt - 90), m.startsAt))) continue;
    const label = MOBILE_BEFORE.test(t.slice(Math.max(0, m.startsAt - 30), m.startsAt)) || MOBILE_AFTER.test(t.slice(m.endsAt, m.endsAt + 20)) ? 'cell' : '';
    const p = toPhone(m.number.number, country, label);
    if (p && !out.some((x) => x.e164 === p.e164)) out.push(p);
  }
  return out;
}

/** tel: links of a page (any element with a tel: href). */
export function telLinks($, country = 'US') {
  const out = [];
  $('[href^="tel:" i]').each((_, a) => {
    const label = `${$(a).text()} ${$(a).attr('aria-label') || ''} ${$(a).attr('title') || ''}`;
    if (/fax/i.test(label)) return;
    const around = $(a).parent().text().replace(/\s+/g, ' ').slice(0, 120);
    const mobile = MOBILE_LABEL.test(label) || MOBILE_BEFORE.test(around.split($(a).text().trim())[0] || '');
    if (/fax/i.test(around) && !/phone|call|tel|office/i.test(around)) return;
    const p = toPhone(decodeURIComponent(($(a).attr('href') || '').slice(4)).replace(/\s+/g, ''), country, mobile ? 'cell' : '');
    if (p && !out.some((x) => x.e164 === p.e164)) out.push(p);
  });
  return out;
}

const ORG_TYPE = /organization|business|service|corporation|company|financial|bank|loan|credit|store|place|office|agent|brand|contactpoint|website|webpage/i;
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; } };

/**
 * schema.org telephone of the site's own business: JSON-LD (Organization / LocalBusiness / FinancialService,
 * their contactPoint) and microdata itemprop="telephone". People, reviews and nodes that point to another
 * domain are left out. Exported for tests.
 */
export function schemaPhones($, pageUrl = null, country = 'US') {
  const out = [];
  const own = hostOf(pageUrl);
  const add = (raw, label = '') => { const p = toPhone(raw, country, label); if (p && !out.some((x) => x.e164 === p.e164)) out.push(p); };
  const walk = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 6) return;
    if (Array.isArray(node)) { node.forEach((n) => walk(n, depth + 1)); return; }
    const types = [].concat(node['@type'] || []).join(' ');
    if (/person|review|rating|event|offer|product/i.test(types)) return;
    const link = node.url || node['@id'];
    const foreign = own && typeof link === 'string' && /^https?:/i.test(link) && hostOf(link) && hostOf(link) !== own;
    if (!foreign && (ORG_TYPE.test(types) || depth > 0) && node.telephone) for (const t of [].concat(node.telephone)) if (typeof t === 'string') add(t, String(node.contactType || ''));
    for (const [k, v] of Object.entries(node)) if (k !== 'review' && k !== 'author' && k !== 'employee' && k !== 'founder' && v && typeof v === 'object') walk(v, depth + 1);
  };
  $('script[type="application/ld+json" i]').each((_, el) => {
    try { walk(JSON.parse($(el).contents().text() || $(el).text())); } catch { /* broken JSON-LD */ }
  });
  $('[itemprop="telephone"]').each((_, el) => {
    if ($(el).closest('[itemtype*="Person" i], [itemprop="review"], [itemprop="author"]').length) return;
    add($(el).attr('content') || $(el).text());
  });
  return out;
}

/** All phones of one page: tel links, schema.org, then the visible text. [{ value, e164, type, how }] */
export function pagePhones(page, country = 'US') {
  const $ = cheerio.load(page.html || '');
  const text = page.text ?? pageText(page.html || '');
  const out = [];
  const add = (list, how) => { for (const p of list) if (!out.some((x) => x.e164 === p.e164)) out.push({ ...p, how }); };
  add(telLinks($, country), 'tel-link');
  add(schemaPhones($, page.url, country), 'schema');
  const inText = phonesInText(text, country);
  // A page that prints many numbers is a list (branches of other companies, a directory): keep only the
  // header/footer numbers then.
  if (inText.length > 8) {
    const edge = $('header, footer, [class*="header" i], [class*="footer" i]').map((_, el) => $(el).text()).get().join('\n');
    add(phonesInText(edge, country), 'text');
  } else add(inText, 'text');
  // A number the page also labels "cell" elsewhere keeps that label.
  for (const p of out) if (p.type === 'unknown' && inText.some((x) => x.e164 === p.e164 && x.type === 'mobile')) p.type = 'mobile';
  return out;
}

/** Business phones of the site pages: [{ value, e164, type, source:'website', url, how }] (tel links first). */
export function collectSitePhones(pages) {
  const out = [];
  for (const page of pages) {
    for (const p of pagePhones(page)) {
      if (!out.some((x) => x.e164 === p.e164)) out.push({ ...p, source: 'website', url: page.url });
    }
  }
  return out;
}

/** Smallest element around the person's name that holds no other known person (their "card"). */
function personCards($, person, people) {
  const cards = [];
  const target = person.name.toLowerCase();
  const { first, last } = nameParts(person.name);
  const others = people.filter((p) => !sameFullName(p.name, person.name)).map((p) => p.name.toLowerCase());
  $('body *').each((_, el) => {
    const own = $(el).contents().filter((__, n) => n.type === 'text').text().replace(/\s+/g, ' ').toLowerCase();
    if (!own.includes(target) && !(own.includes(first.toLowerCase()) && own.includes(last.toLowerCase()))) return;
    let node = $(el);
    for (let i = 0; i < 6 && node.length; i++) {
      const text = node.text().replace(/\s+/g, ' ');
      if (others.some((o) => text.toLowerCase().includes(o))) break;
      if (text.length > 900) break;
      if (node.find('a[href^="tel:" i]').length || /\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/.test(text)) { cards.push(node); break; }
      node = node.parent();
    }
  });
  return cards;
}

/**
 * The owner's own phone from team/contact pages. Numbers equal to the company's main line are not "direct".
 * Returns { value, e164, type, source, url } | null
 */
export function ownerPhoneFromPages(pages, person, people, mainE164s = []) {
  for (const page of pages) {
    const $ = cheerio.load(page.html);
    for (const card of personCards($, person, people)) {
      const sub = cheerio.load(card.html() || '');
      const found = [...telLinks(sub), ...phonesInText(card.text())].filter((p) => !mainE164s.includes(p.e164));
      if (found.length) return { ...found[0], source: 'website', url: page.url };
    }
    // "Call John at (305) 555-1212" / "reach Jane directly at ..."
    const { first } = nameParts(person.name);
    const re = new RegExp(`(?:call|text|reach|contact)\\s+${first}(?:\\s+${nameParts(person.name).last})?\\s+(?:directly\\s+)?(?:at|on)\\s*:?\\s*([+()\\d][\\d\\s().-]{8,18}\\d)`, 'i');
    const m = page.text.match(re);
    if (m) {
      const p = toPhone(m[1]);
      if (p && !mainE164s.includes(p.e164)) return { ...p, source: 'website', url: page.url };
    }
  }
  return null;
}

/** vCard links (.vcf) on pages: [{ url }] */
export function vcardLinks(pages) {
  const out = [];
  for (const page of pages) {
    const $ = cheerio.load(page.html);
    $('a[href$=".vcf" i], a[href*=".vcf?" i]').each((_, a) => {
      try { const u = new URL($(a).attr('href'), page.url).toString(); if (!out.includes(u)) out.push(u); } catch { /* bad href */ }
    });
  }
  return out;
}

/** Parse a vCard: { name, phones: [{ value, e164, type, kind }], emails: [] } */
export function parseVcard(text) {
  const lines = String(text || '').replace(/\r\n[ \t]/g, '').split(/\r?\n/);
  const out = { name: null, phones: [], emails: [] };
  for (const line of lines) {
    const [rawKey, ...rest] = line.split(':');
    const value = rest.join(':').trim();
    const key = rawKey.toUpperCase();
    if (key === 'FN') out.name = value;
    else if (key.startsWith('TEL') && !/FAX/.test(key)) {
      const p = toPhone(value, 'US', /CELL/.test(key) ? 'cell' : '');
      if (p) out.phones.push({ ...p, kind: /CELL/.test(key) ? 'cell' : /WORK/.test(key) ? 'work' : 'other' });
    } else if (key.startsWith('EMAIL')) out.emails.push(value.toLowerCase());
  }
  return out;
}

/**
 * A phone number printed right after the person's name in a short text (a search-result quote such as
 * "contact Jane Doe at (305) 555-0100"). Returns { value, e164, type } | null.
 */
export function phoneNearName(text, name, reach = 45) {
  const t = String(text || '').replace(/\s+/g, ' ');
  for (const o of nameOffsets(t, name)) {
    const after = t.slice(o.end, o.end + reach);
    const p = phonesInText(after)[0];
    if (p) return p;
  }
  return null;
}
