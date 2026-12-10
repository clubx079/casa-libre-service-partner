// FlipperForce lender directory (flipperforce.com/lender-states/<state>): curated lenders per state,
// grouped as small local / large HQ'd in state / niche regional / mid-market national / institutional
// giants. Each lender page links the lender's own website. robots.txt allows these paths.
import * as cheerio from 'cheerio';
import { stateInText } from './states.js';
import { productsFromLabels } from './products.js';

export const FF_BASE = 'https://flipperforce.com';
const SOURCE = 'flipperforce';
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

export const ffStateUrl = (st) => `${FF_BASE}/lender-states/${st.slug}`;

/** Size tier from FlipperForce's section heading. */
export function tierOf(heading) {
  const h = String(heading || '').toLowerCase();
  if (/institutional|giant/.test(h)) return 'national_giant';
  if (/large lenders/.test(h)) return 'large_in_state';
  if (/mid-market/.test(h)) return 'mid_market';
  if (/small local/.test(h)) return 'small_local';
  if (/niche|specialized/.test(h)) return 'niche_regional';
  if (/local lenders/.test(h)) return 'local';
  if (/national lenders/.test(h)) return 'national';
  return null;
}

/** Parse a state page: [{ name, url, tier, hq, labels }] in page order, one per lender slug. */
export function parseFfState(html) {
  const $ = cheerio.load(html);
  const out = new Map();
  let tier = null;
  $('h3.uui-heading-medium, h3.uui-heading-xsmall, a[href^="/lenders/"]').each((_, el) => {
    if (el.tagName === 'h3') { const t = tierOf($(el).text()); if (t || /featured/i.test($(el).text())) tier = t; return; }
    const href = $(el).attr('href');
    if (!/^\/lenders\/[a-z0-9-]+$/.test(href)) return;
    const url = FF_BASE + href;
    const card = $(el).closest('.lender-card, [class*="lender-list"], .w-dyn-item');
    const name = clean($(el).find('h3').first().text()) || clean(card.find('h3').first().text()) || clean($(el).text());
    const prev = out.get(url);
    if (prev) { if (!prev.tier && tier) prev.tier = tier; return; }
    if (!name) return;
    out.set(url, {
      name,
      url,
      tier, // null while inside "Featured Lenders"
      hq: clean(card.find('.headquarters').first().text()) || null,
      labels: card.find('.uui-blog01_category-link').map((_, a) => clean($(a).text())).get(),
    });
  });
  return [...out.values()];
}

/** Parse a lender page: own website (utm stripped), LinkedIn company URL, HQ text. */
export function parseFfLender(html) {
  const $ = cheerio.load(html);
  let website = null;
  $('a[href^="http"]').each((_, a) => {
    if (website) return;
    const href = $(a).attr('href');
    if (/flipperforce\.com|linkedin\.com|twitter\.com|facebook\.com|youtube\.com|instagram\.com|website-files\.com/i.test(href)) return;
    if (/^website$/i.test(clean($(a).text())) || $(a).hasClass('lender-name-sidebar')) website = href;
  });
  if (website) {
    try { const u = new URL(website); for (const k of [...u.searchParams.keys()]) if (/^utm_/i.test(k)) u.searchParams.delete(k); website = u.toString(); } catch { website = null; }
  }
  const linkedin = $('a[href*="linkedin.com/company/"]').first().attr('href') || null;
  return { website, linkedin };
}

/** Yields raw lender entries for the given states (state page + each lender page for the website). */
export async function* discoverFlipperforce({ states, fetcher, log, lenderPages = true }) {
  const seen = new Map();
  for (const st of states) {
    const url = ffStateUrl(st);
    const page = await fetcher.get(url);
    if (!page) { log?.(`flipperforce: no page for ${st.abbr}`); continue; }
    const lenders = parseFfState(page.html);
    log?.(`flipperforce: ${st.abbr} → ${lenders.length} lenders`);
    for (const l of lenders) {
      let site = seen.get(l.url);
      if (!site && lenderPages) {
        const lp = await fetcher.get(l.url);
        site = lp ? parseFfLender(lp.html) : { website: null, linkedin: null };
        seen.set(l.url, site);
      }
      const hqCity = l.hq ? l.hq.split(',')[0].trim() : null;
      yield {
        company: l.name,
        website: site?.website || null,
        sourceProfileUrl: l.url,
        hq: l.hq ? { city: hqCity, state: stateInText(l.hq) } : undefined,
        discoveredFrom: { source: SOURCE, url, detail: `${l.tier ? l.tier.replace(/_/g, ' ') + ' ' : ''}lender for ${st.name}${l.hq ? ', HQ ' + l.hq : ''}` },
        products: productsFromLabels(l.labels),
        linkedinCompany: site?.linkedin || null,
        size: { ffTier: l.tier },
        regionState: st.abbr,
      };
    }
  }
}
