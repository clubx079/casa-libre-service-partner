// WhatsApp numbers a lender publishes on its own pages: wa.me/<n>, api.whatsapp.com/send?phone=<n>,
// whatsapp://send?phone=<n> links and "WhatsApp: +1 305 ..." text. Every number keeps the page it was seen on.
// A number counts as the OWNER's only when the page ties it to the owner (the link or text sits in the owner's
// own card: the smallest block around their name that names nobody else). Pure: no network.
import * as cheerio from 'cheerio';
import { toPhone } from './phones.js';
import { nameParts, sameFullName } from '../people/names.js';
import { pageText } from '../../extract.js';

const LINK_SELECTOR = 'a[href*="wa.me/" i], a[href*="whatsapp.com/send" i], a[href^="whatsapp:" i], a[href*="api.whatsapp.com" i], a[href*="web.whatsapp.com" i]';

/** A WhatsApp link -> E.164 number ('+13055551212') or null. */
export function whatsappFromHref(href, country = 'US') {
  const h = String(href || '').trim();
  if (!/wa\.me\/|whatsapp\.com\/|^whatsapp:/i.test(h)) return null;
  let digits = null;
  const m = h.match(/wa\.me\/\+?(\d[\d-]{6,18}\d)/i) || h.match(/[?&]phone=(?:%2B|\+)?(\d[\d-]{6,18}\d)/i);
  if (m) digits = m[1].replace(/\D/g, '');
  if (!digits) return null;
  // wa.me numbers are written in full international form; on a US site a bare 10-digit number is a US number,
  // elsewhere a number that is not valid with a + is read as a local number of the business's country.
  const cc = String(country || 'US').toUpperCase();
  const p = cc === 'US' ? toPhone(digits.length === 10 ? digits : `+${digits}`, 'US') : (toPhone(`+${digits}`, cc) || toPhone(digits, cc));
  return p ? p.e164 : null;
}

// Only the word WhatsApp counts as a label ("WA" is also Washington state).
const LABEL = /\bwhats\s?app\b(?:\s*(?:us|me|only|number|no|chat|message|line|n[uú]mero|nro|al|a[lo]?|el|para|pelo|no)\b\.?)*\s*(?:at|on)?[\s:#\-–(]*$/i;

/** "WhatsApp: +1 (305) 555-1212" style numbers in a text. [{ e164, value }] */
export function whatsappInText(text, country = 'US') {
  const t = String(text || '').replace(/\s+/g, ' ');
  const out = [];
  const re = /(\+?\d[\d\s().-]{8,18}\d)/g;
  let m;
  while ((m = re.exec(t))) {
    const before = t.slice(Math.max(0, m.index - 28), m.index);
    if (!LABEL.test(before)) continue;
    const p = toPhone(m[1], country);
    if (p && !out.some((x) => x.e164 === p.e164)) out.push({ e164: p.e164, value: p.value });
  }
  return out;
}

// The smallest block around an element (up to 6 levels) that names the person and nobody else.
function cardOwner($, el, people) {
  let node = $(el);
  for (let i = 0; i < 7 && node.length; i++) {
    const text = node.text().replace(/\s+/g, ' ').toLowerCase();
    if (text.length > 900) return null;
    const named = people.filter((p) => {
      const { first, last } = nameParts(p.name);
      return text.includes(String(p.name).toLowerCase()) || (first && last && text.includes(first.toLowerCase()) && text.includes(last.toLowerCase()));
    });
    if (named.length > 1) return null;
    if (named.length === 1) return named[0];
    node = node.parent();
  }
  return null;
}

/**
 * WhatsApp numbers on one page: [{ value, e164, url, how: 'link'|'text', person: name|null }].
 * people: [{ name }] the lender's known people (decision maker first) for tying a number to a person.
 */
export function pageWhatsApp(page, people = [], country = 'US') {
  if (!page?.html) return [];
  const $ = cheerio.load(page.html);
  const out = [];
  const known = (people || []).filter((p) => p?.name);
  const add = (e164, how, person) => {
    const p = toPhone(e164, country);
    if (!p) return;
    const cur = out.find((x) => x.e164 === p.e164);
    if (cur) { if (!cur.person && person) cur.person = person; return; }
    out.push({ value: p.value, e164: p.e164, url: page.url || null, how, person: person || null });
  };
  $(LINK_SELECTOR).each((_, a) => {
    const e164 = whatsappFromHref($(a).attr('href'), country);
    if (e164) add(e164, 'link', cardOwner($, a, known)?.name || null);
  });
  // Text: label right before the number. Tied to a person only through the element that holds the text.
  const text = page.text ?? pageText(page.html);
  const inText = whatsappInText(text, country);
  if (inText.length) {
    $('body *').each((_, el) => {
      const own = $(el).contents().filter((__, n) => n.type === 'text').text();
      if (!/whats\s?app/i.test(own) && !/whats\s?app/i.test($(el).text().slice(0, 200))) return;
      for (const w of whatsappInText($(el).text(), country)) {
        if (!inText.some((x) => x.e164 === w.e164)) continue;
        const who = cardOwner($, el, known);
        if (who) add(w.e164, 'text', who.name);
      }
    });
    for (const w of inText) add(w.e164, 'text', null);
  }
  return out;
}

/**
 * WhatsApp numbers across the lender's pages: { business: [...], owner: {...}|null }.
 * owner = a number tied to the decision maker on the page (never a guess: the page must name them).
 */
export function collectWhatsApp(pages, { dm = null, people = [], country = 'US' } = {}) {
  const all = [];
  const known = [...(dm ? [dm] : []), ...(people || []).filter((p) => !dm || !sameFullName(p.name, dm.name))];
  for (const page of pages || []) {
    for (const w of pageWhatsApp(page, known, country)) {
      const cur = all.find((x) => x.e164 === w.e164);
      if (cur) { if (!cur.person && w.person) Object.assign(cur, { person: w.person, url: w.url }); continue; }
      all.push(w);
    }
  }
  const mine = dm ? all.filter((w) => w.person && sameFullName(w.person, dm.name)) : [];
  const owner = mine.length === 1 ? { value: mine[0].value, e164: mine[0].e164, source: 'website', url: mine[0].url, how: mine[0].how, who: dm.name } : null;
  const business = all.filter((w) => !owner || w.e164 !== owner.e164)
    .map((w) => ({ value: w.value, e164: w.e164, source: 'website', url: w.url, how: w.how, ...(w.person ? { who: w.person } : {}) }));
  return { business, owner };
}

/** Old records kept WhatsApp numbers as plain strings: give them the object shape (seen on the lender's site). */
export function normalizeWhatsApp(list, fallbackUrl = null, country = 'US') {
  const out = [];
  for (const w of list || []) {
    const raw = typeof w === 'string' ? w : w?.e164 || w?.value;
    const p = raw ? toPhone(raw, country) : null;
    if (!p || out.some((x) => x.e164 === p.e164)) continue;
    out.push(typeof w === 'string' ? { value: p.value, e164: p.e164, source: 'website', url: fallbackUrl } : { ...w, value: w.value || p.value, e164: p.e164 });
  }
  return out;
}

/** Add one WhatsApp entry to a list (deduped by number). Returns true when added. */
export function addWhatsApp(list, w) {
  if (!w?.e164 || list.some((x) => (typeof x === 'string' ? x : x?.e164) === w.e164)) return false;
  list.push(w);
  return true;
}
