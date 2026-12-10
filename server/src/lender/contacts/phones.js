// Business phones (fax numbers dropped) and the owner's direct line (from their own team card, a
// "call John at ..." sentence, or a vCard on the team page).
import * as cheerio from 'cheerio';
import { findPhoneNumbersInText, parsePhoneNumberFromString } from 'libphonenumber-js/max';
import { nameParts, sameFullName } from '../people/names.js';
import { nameOffsets } from '../people/mentions.js';

const TYPE = { MOBILE: 'mobile', FIXED_LINE: 'landline', FIXED_LINE_OR_MOBILE: 'landline_or_mobile', TOLL_FREE: 'toll_free', VOIP: 'voip' };

export function toPhone(raw, country = 'US') {
  const p = parsePhoneNumberFromString(String(raw || ''), country);
  if (!p || !p.isValid()) return null;
  return { value: p.formatNational(), e164: p.number, type: TYPE[p.getType()] || 'unknown' };
}

const FAX_BEFORE = /(fax|facsimile|\bf\s*[:.)]|\bfx\b)[\s:.#-]*$/i;

/** Phone numbers in a text with fax numbers removed. Exported for tests. */
export function phonesInText(text, country = 'US') {
  const t = String(text || '');
  const out = [];
  for (const m of findPhoneNumbersInText(t, { defaultCountry: country, v2: true })) {
    if (!m.number?.isValid()) continue;
    const before = t.slice(Math.max(0, m.startsAt - 14), m.startsAt);
    if (FAX_BEFORE.test(before)) continue;
    const p = toPhone(m.number.number, country);
    if (p && !out.some((x) => x.e164 === p.e164)) out.push(p);
  }
  return out;
}

/** tel: links of a page. */
export function telLinks($, country = 'US') {
  const out = [];
  $('a[href^="tel:" i]').each((_, a) => {
    const label = `${$(a).text()} ${$(a).attr('aria-label') || ''} ${$(a).attr('title') || ''}`;
    if (/fax/i.test(label)) return;
    const p = toPhone(decodeURIComponent(($(a).attr('href') || '').slice(4)).replace(/\s+/g, ''), country);
    if (p && !out.some((x) => x.e164 === p.e164)) out.push(p);
  });
  return out;
}

/** Business phones of the site pages: [{ value, e164, type, source:'website', url }] (tel links first). */
export function collectSitePhones(pages) {
  const out = [];
  for (const page of pages) {
    const $ = cheerio.load(page.html);
    for (const p of [...telLinks($), ...phonesInText(page.text)]) {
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
      const p = toPhone(value);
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
