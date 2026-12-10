// American Association of Private Lenders member directory (aaplonline.com/search-results/):
// category "Private Lender" filtered by service-area state. Each entry gives the company, the AAPL
// member (usually a principal) and categories. No website on the public page -> resolver.
// robots.txt allows the directory.
import * as cheerio from 'cheerio';
import { productsFromLabels, productsFromText } from './products.js';

export const AAPL_BASE = 'https://aaplonline.com';
const SOURCE = 'aapl';
const PRIVATE_LENDER_CATEGORY = '7845';
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

export function aaplSearchUrl(stateAbbr, page = 1) {
  const q = new URLSearchParams();
  if (page > 1) q.set('paged', String(page));
  q.set('q', '');
  q.set('c', PRIVATE_LENDER_CATEGORY);
  q.append('cf[8857][]', stateAbbr);
  return `${AAPL_BASE}/search-results/?${q.toString()}`;
}

/** Parse a directory/search page -> { entries: [{ name, url, member, description, categories }], hasNext }. */
export function parseAaplList(html) {
  const $ = cheerio.load(html);
  const entries = [];
  $('.acadp-entry').each((_, e) => {
    const a = $(e).find('.acadp-listings-title-block a').first();
    const name = clean(a.text());
    if (!name) return;
    entries.push({
      name,
      url: a.attr('href') || null,
      member: clean($(e).find('small.text-muted').first().text()) || null,
      description: clean($(e).find('.acadp-listings-desc').text()).replace(/\.\.\.$/, ''),
      categories: $(e).find('.glyphicon-briefcase').parent().find('a').map((_, x) => clean($(x).text())).get(),
    });
  });
  const hasNext = $('a.page-numbers.next, a.next.page-numbers').length > 0
    || $('a.page-numbers').filter((_, x) => /next|›|»/i.test($(x).text())).length > 0;
  return { entries, hasNext };
}

export async function* discoverAapl({ states, fetcher, log, maxPages = 10 }) {
  for (const st of states) {
    let count = 0;
    for (let page = 1; page <= maxPages; page++) {
      const url = aaplSearchUrl(st.abbr, page);
      const res = await fetcher.get(url);
      if (!res) break;
      const { entries, hasNext } = parseAaplList(res.html);
      for (const e of entries) {
        if (!e.categories.some((c) => /lender|lending/i.test(c))) continue;
        count++;
        yield {
          company: e.name,
          sourceProfileUrl: e.url,
          discoveredFrom: { source: SOURCE, url: e.url || url, detail: `AAPL member serving ${st.abbr}${e.member ? '; member contact ' + e.member : ''}; ${e.categories.join(', ')}` },
          products: [...new Set([...productsFromLabels(e.categories), ...productsFromText(e.description)])],
          people: e.member ? [{ name: e.member, title: null, sources: [{ source: SOURCE, url: e.url || url }] }] : [],
          aaplCategories: e.categories,
          description: e.description,
          regionState: st.abbr,
        };
      }
      if (!entries.length || !hasNext) break;
    }
    log?.(`aapl: ${st.abbr} → ${count} lender members`);
  }
}

/**
 * Parse one AAPL member listing (aaplonline.com/directory/<slug>/): the member's own website, phone,
 * address, member name and service area. -> { name, website, phone, hq, member, serviceArea, description }
 */
export function parseAaplListing(html) {
  const $ = cheerio.load(html);
  const box = $('.acadp-listing').first();
  if (!box.length) return null;
  const field = (label) => {
    let v = null;
    box.find('li.list-group-item').each((_, li) => {
      if (clean($(li).find('.text-primary').first().text()).toLowerCase() === label) v = clean($(li).find('.text-muted').first().text());
    });
    return v;
  };
  let website = box.find('.acadp-website a[href]').first().attr('href') || null;
  if (website && !/^https?:\/\//i.test(website)) website = `http://${website.replace(/^\/+/, '')}`;
  try { if (website) new URL(website); } catch { website = null; }
  const street = clean(box.find('.acadp-street-address').text()) || null;
  const city = clean(box.find('.acadp-city-address').text()) || null;
  const state = clean(box.find('.acadp-state-address').text()).toUpperCase() || null;
  const zip = clean(box.find('.acadp-state-zipcode').text()) || null;
  const area = field('service area');
  return {
    name: clean(box.find('h1').first().text()) || null,
    website,
    phone: clean(box.find('.acadp-phone-number').first().text()) || null,
    hq: { city, state: /^[A-Z]{2}$/.test(state || '') ? state : null, address: [street, city, [state, zip].filter(Boolean).join(' ')].filter(Boolean).join(', ') || null },
    member: field('member name'),
    serviceArea: area ? area.split(/\s+/).filter((x) => /^(?:[A-Z]{2}|D\.C\.|Nationwide|Canada|International)$/.test(x)) : [],
    description: clean(box.find('.col-md-8 > p').not(':has(img)').text()) || null,
  };
}

/** Keep only the listing block of an AAPL listing page (pages are ~2 MB of theme markup). */
export function trimAaplListing(html) {
  const $ = cheerio.load(html);
  const box = $('.acadp-listing').first();
  return box.length ? `<html><body>${$.html(box).replace(/<form[\s\S]*?<\/form>/g, '')}</body></html>` : html;
}

export const isAaplListingUrl = (u) => /^https:\/\/aaplonline\.com\/directory\/[a-z0-9-]+\/?$/i.test(String(u || ''));
