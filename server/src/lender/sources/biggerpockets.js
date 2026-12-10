// BiggerPockets lender finder (biggerpockets.com/<st>/lenders?page=N): lenders who fund investment
// property in a state, with NMLS number and loan specialties. Many are retail mortgage loan officers,
// so only entries with investor/private products are kept. Business pages are client-rendered (no
// website in the HTML), so websites come from the resolver. robots.txt allows these list pages.
import * as cheerio from 'cheerio';
import { productsFromLabels, productsFromText } from './products.js';

export const BP_BASE = 'https://www.biggerpockets.com';
const SOURCE = 'biggerpockets';
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

export const bpStateUrl = (st, page = 1) => `${BP_BASE}/${st.abbr.toLowerCase()}/lenders${page > 1 ? `?page=${page}` : ''}`;

// Private/hard-money shops tick "Hard/Private" or "Balance Sheet"; retail mortgage shops also tick
// "Conventional & Gov." and are skipped.
const PRIVATE_LABEL = /hard\/private|balance sheet/i;
const RETAIL_LABEL = /conventional & gov/i;

/** Parse a state list page -> { total, lenders: [{ name, url, nmls, labels, description, person, company }] }. */
export function parseBpState(html) {
  const $ = cheerio.load(html);
  const total = Number((clean($('h2').filter((_, e) => /^All \d+ lenders/.test($(e).text())).first().text()).match(/All (\d+)/) || [])[1]) || null;
  const out = new Map();
  $('article').each((_, art) => {
    const a = $(art).find('h3 a[href^="/business/page/"]').first();
    if (!a.length) return;
    const url = BP_BASE + a.attr('href');
    if (out.has(url)) return;
    const name = clean(a.text());
    const ps = $(art).find('p').map((_, p) => clean($(p).text())).get();
    const nmls = (ps.join(' ').match(/NMLS #\s*(\d{3,})/) || [])[1] || null;
    const labels = $(art).find('ul[aria-label*="Loan types"] li').map((_, li) => clean($(li).text())).get();
    const description = clean($(art).find('p.pk-white-space_pre-line, p[class*="pre-line"]').first().text());
    // "Jeremy Dean - CMG Home Loans": a loan officer at a company.
    const m = name.match(/^([A-Z][a-zA-Z.'-]+(?: [A-Z][a-zA-Z.'-]+){1,2})\s+[-–|,]\s+(.+)$/);
    out.set(url, { name, url, nmls, labels, description, person: m ? m[1] : null, company: m ? clean(m[2]) : name });
  });
  return { total, lenders: [...out.values()] };
}

export async function* discoverBiggerpockets({ states, fetcher, log, maxPages = 25 }) {
  for (const st of states) {
    let kept = 0; let seen = 0;
    for (let page = 1; page <= maxPages; page++) {
      const url = bpStateUrl(st, page);
      const res = await fetcher.get(url);
      if (!res) break;
      const { total, lenders } = parseBpState(res.html);
      if (!lenders.length) break;
      seen += lenders.length;
      for (const l of lenders) {
        const labelText = l.labels.join(' | ');
        const privateish = PRIVATE_LABEL.test(labelText) || /hard money|private (?:money )?lender|private money/i.test(l.description);
        if (!privateish || RETAIL_LABEL.test(labelText)) continue;
        kept++;
        yield {
          company: l.company,
          sourceProfileUrl: l.url,
          discoveredFrom: { source: SOURCE, url, detail: `BiggerPockets ${st.abbr} lender${l.nmls ? ', NMLS #' + l.nmls : ''}${l.labels.length ? '; ' + l.labels.slice(0, 5).join(', ') : ''}` },
          nmls: l.nmls,
          products: [...new Set([...productsFromLabels(l.labels), ...productsFromText(l.description)])],
          people: l.person ? [{ name: l.person, title: 'loan officer (BiggerPockets listing)', sources: [{ source: SOURCE, url: l.url }] }] : [],
          description: l.description,
          regionState: st.abbr,
        };
      }
      if (total && seen >= total) break;
    }
    log?.(`biggerpockets: ${st.abbr} → ${seen} listed, ${kept} with investor/private products`);
  }
}
