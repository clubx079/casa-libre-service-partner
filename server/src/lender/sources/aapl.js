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
