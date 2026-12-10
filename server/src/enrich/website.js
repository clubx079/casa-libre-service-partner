import * as cheerio from 'cheerio';
import pLimit from 'p-limit';
import { config } from '../config.js';
import { httpGet } from '../http.js';
import { renderPage } from '../browser.js';
import {
  extractEmails, extractPhones, extractWhatsApp, extractSocials, extractPeople, pickInternalLinks, pageText,
} from '../extract.js';

// Shared limiter so JS rendering never opens too many browser contexts at once.
const renderLimit = pLimit(4);

const CRAWL_BUDGET_MS = 40000;

const beforeDeadline = (promise, deadline) => Promise.race([
  promise,
  new Promise((r) => setTimeout(() => r(null), Math.max(0, deadline - Date.now()))),
]);

// Firewall / bot-check pages: their text must never be mined for names or emails.
const BLOCK_PAGE = /your access to this site has been limited|attention required! \| cloudflare|access denied|request unsuccessful\. incapsula|checking your browser before accessing|sucuri website firewall|are you a robot/i;

async function load(url, allowRender, deadline) {
  if (Date.now() >= deadline) return null;
  let page = await beforeDeadline(httpGet(url).then((p) => ({ ...p, fetched: true })).catch(() => null), deadline);
  if (page && BLOCK_PAGE.test(page.html.slice(0, 20000))) page = null;
  const textLen = page ? page.html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/gi, ' ').replace(/\s+/g, ' ').length : 0;
  // Empty-looking pages are usually client-rendered apps (Wix, React, etc.).
  if (allowRender && (!page || textLen < 400) && Date.now() < deadline - 3000) {
    const rendered = await beforeDeadline(renderLimit(() => (Date.now() < deadline - 3000 ? renderPage(url) : null)).catch(() => null), deadline);
    if (rendered && !BLOCK_PAGE.test(rendered.html.slice(0, 20000))) page = rendered;
  }
  return page;
}

function analyze(page, country) {
  // $ keeps scripts (JSON-LD, Cloudflare emails); text comes from a stripped, spaced copy.
  const $ = cheerio.load(page.html);
  const text = pageText(page.html);
  return {
    $,
    text,
    emails: extractEmails($, text),
    phones: extractPhones($, text, country),
    whatsapp: extractWhatsApp($),
    socials: extractSocials($),
    people: extractPeople($, text),
  };
}

// Other names the company goes by: site name, page title, structured data, legal name in the footer.
export function companyNames($, text) {
  const names = new Set();
  const add = (s) => {
    const v = String(s || '').replace(/\s+/g, ' ').trim();
    if (v.length >= 3 && v.length <= 80) names.add(v);
  };
  add($('meta[property="og:site_name"]').attr('content'));
  const title = $('title').first().text();
  for (const part of title.split(/\s+[|–—-]\s+|\s*\|\s*/)) if (part && part.split(' ').length <= 6) add(part);
  $('script[type="application/ld+json"]').each((_, s) => {
    try {
      const data = JSON.parse($(s).contents().text());
      for (const n of [].concat(data, data['@graph'] || [])) {
        if (n && /Organization|LocalBusiness|Dentist|LegalService|RealEstateAgent|HomeAndConstructionBusiness/i.test([].concat(n['@type']).join(' '))) {
          add(n.name); add(n.legalName);
        }
      }
    } catch { /* invalid JSON-LD */ }
  });
  const legal = String(text || '').match(/(?:©|copyright)\s*(?:\d{4}\s*[-–]?\s*)?(?:\d{4})?\s*,?\s*([A-Z][\w&.,' -]{2,60}?(?:LLC|L\.L\.C\.|Inc\.?|Ltd\.?|P\.?C\.?|PLLC|Corp\.?|Group|Company))/i);
  if (legal) add(legal[1]);
  return [...names];
}

/** Crawl a business website: homepage + the most relevant contact/about/team pages. */
export async function crawlSite(website, { country } = {}) {
  const result = { finalUrl: null, pages: [], emails: [], phones: [], whatsapp: [], socials: { linkedinPeople: [] }, people: [], texts: [], error: null };
  const deadline = Date.now() + CRAWL_BUDGET_MS;
  const home = await load(website, true, deadline);
  if (!home) { result.error = 'website unreachable'; return result; }
  result.finalUrl = home.url;

  const merge = (url, a, label) => {
    result.pages.push(url);
    for (const e of a.emails) if (!result.emails.some((x) => x.email === e)) result.emails.push({ email: e, page: url });
    for (const p of a.phones) if (!result.phones.some((x) => x.e164 === p.e164)) result.phones.push({ ...p, page: url });
    for (const w of a.whatsapp) if (!result.whatsapp.includes(w)) result.whatsapp.push(w);
    for (const [k, v] of Object.entries(a.socials)) {
      if (k === 'linkedinPeople') v.forEach((u) => !result.socials.linkedinPeople.includes(u) && result.socials.linkedinPeople.push(u));
      else if (!result.socials[k]) result.socials[k] = v;
    }
    for (const p of a.people) result.people.push({ ...p, page: url });
    result.texts.push({ label, url, text: a.text.slice(0, 6000) });
  };

  const homeA = analyze(home, country);
  merge(home.url, homeA, 'home');
  result.companyNames = companyNames(homeA.$, homeA.text);

  let links = pickInternalLinks(homeA.$, home.url, config.maxPagesPerSite - 1);
  if (links.length < 2) {
    const base = new URL(home.url);
    for (const p of ['/contact', '/about', '/contact-us', '/about-us', '/team']) {
      const u = new URL(p, base).toString();
      if (!links.includes(u)) links.push(u);
    }
    links = links.slice(0, config.maxPagesPerSite - 1);
  }

  const limit = pLimit(3);
  // Only render subpages in a browser when the homepage itself needed rendering (JS-built site).
  const homeWasRendered = !home.fetched;
  if (homeWasRendered) links = links.slice(0, 3);
  const pages = await Promise.all(links.map((u) => limit(() => load(u, homeWasRendered, deadline).then((p) => (p ? { u, p } : null)))));
  for (const item of pages.filter(Boolean)) merge(item.p.url, analyze(item.p, country), new URL(item.u).pathname);

  // Deduplicate people by name, keep the highest rank.
  const byName = new Map();
  for (const p of result.people) {
    const k = p.name.toLowerCase().replace(/^dr\.?\s+/, '');
    if (!byName.has(k) || byName.get(k).rank < p.rank) byName.set(k, p);
  }
  result.people = [...byName.values()].sort((a, b) => b.rank - a.rank);
  return result;
}
