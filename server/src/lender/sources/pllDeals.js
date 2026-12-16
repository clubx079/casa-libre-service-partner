// PrivateLenderLink funded-deal pages (privatelenderlink.com/transaction/<id>/, listed in transaction-sitemap.xml):
// one page per loan a member lender funded, with the funder (and its PLL profile), amount, loan type, property
// city/state and an approximate funding date. A dated funded deal is the strongest activity evidence we have
// (report §3.3 #1) and a ready call reason ("you funded a $1.2M bridge in Tampa in October").
// Only pages changed inside the look-back window are read (a deal funded in the window was posted in it).
// robots.txt only blocks /wp-admin/.
import * as cheerio from 'cheerio';
import { stateFrom } from './states.js';
import { productsFromText } from './products.js';
import { parseSitemap } from './directoryUtil.js';
import { readPages } from './pageMemo.js';
import { parsePllProfile, PLL_BASE } from './privatelenderlink.js';

export const PLL_TX_SITEMAP = `${PLL_BASE}/transaction-sitemap.xml`;
export const SOURCE = 'pll_deals';
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const profileUrlOf = (h) => { try { const u = new URL(h, PLL_BASE); return /\/profile\//.test(u.pathname) ? `${u.origin}${u.pathname.replace(/\/?$/, '/')}` : null; } catch { return null; } };

/** "08/28/2026" -> "2026-08-28" */
function isoDate(s) {
  const m = String(s || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
}

/** Transaction page -> { url, title, funder, funderProfileUrl, amount, amountText, date, loanType, propertyType, city, state } | null */
export function parsePllTransaction(html, url) {
  const $ = cheerio.load(html);
  let ld = null;
  $('script[type="application/ld+json"]').each((_, s) => {
    if (ld) return;
    try { const j = JSON.parse($(s).text()); if ([].concat(j['@type']).includes('Project')) ld = j; } catch { /* skip */ }
  });
  const facts = {};
  $('.trans-info-card').each((_, c) => { facts[clean($(c).find('.card-label').text()).toLowerCase()] = clean($(c).find('.card-label').nextAll().text()); });
  const funderA = $('.transaction-header a[href*="/profile/"]').first();
  const funder = clean(ld?.funder?.name) || clean(funderA.text()) || null;
  if (!funder) return null;
  const amountText = clean($('.transaction-header .trans-amount').first().text()) || null;
  const amount = amountText ? Number(amountText.replace(/[^0-9.]/g, '')) || null : null;
  const addr = ld?.location?.address || {};
  const city = clean(addr.addressLocality) || facts['property city'] || null;
  const st = stateFrom(clean(addr.addressRegion) || facts['property state']);
  return {
    url,
    title: clean(ld?.name) || clean($('h1').first().text()) || null,
    funder,
    funderProfileUrl: profileUrlOf(ld?.funder?.url || funderA.attr('href')),
    amount,
    amountText,
    date: isoDate(facts['approx. funding date']),
    loanType: facts['private loan type'] || null,
    propertyType: facts['property type'] || null,
    city,
    state: st?.abbr || null,
  };
}

const monthsAgo = (now, n) => { const d = new Date(now); d.setUTCMonth(d.getUTCMonth() - n); return d.toISOString().slice(0, 10); };
const dealKey = (d) => d.funderProfileUrl || `n:${clean(d.funder).toLowerCase()}`;
const indexes = new WeakMap();

/**
 * Read the funded deals of the last `sinceMonths` months -> { deals, byFunder: Map(key -> deals newest first), since }.
 * Shared per fetcher (discovery and the per-lender match read the pages once).
 */
export function loadPllDeals({ fetcher, log, sinceMonths = 24, now = new Date(), maxPages = 1500, cacheOnly = false } = {}) {
  const prev = indexes.get(fetcher);
  if (prev && prev.sinceMonths === sinceMonths && (!prev.cacheOnly || cacheOnly)) return prev.promise;
  const since = monthsAgo(now, sinceMonths);
  const promise = (async () => {
    const sm = await fetcher.get(PLL_TX_SITEMAP, { ttlDays: 3, cacheOnly });
    if (!sm) { log?.('pll deals: transaction sitemap unavailable'); return { deals: [], byFunder: new Map(), since, unavailable: true }; }
    const pages = parseSitemap(sm.html).filter((x) => /\/transaction\/\d+\/?$/.test(x.url) && (!x.lastmod || x.lastmod.slice(0, 10) >= since)).slice(0, maxPages);
    const deals = [];
    let older = 0; let failed = 0;
    // Funded deals never change once posted: keep them a long time.
    for (const d of await readPages({ urls: pages.map((p) => p.url), name: 'pll_deals', fetcher, parse: parsePllTransaction, ttlDays: 120, maxAgeDays: 3650, cacheOnly, log, label: 'deal pages' })) {
      if (!d) { failed++; continue; }
      if (!d.date || d.date < since) { older++; continue; }
      deals.push(d);
    }
    deals.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    const byFunder = new Map();
    for (const d of deals) { const k = dealKey(d); if (!byFunder.has(k)) byFunder.set(k, []); byFunder.get(k).push(d); }
    log?.(`pll deals: ${deals.length} deals funded since ${since} (${pages.length} pages read, ${older} older or undated, ${failed} not loaded), ${byFunder.size} funders`);
    return { deals, byFunder, since };
  })();
  indexes.set(fetcher, { promise, cacheOnly, sinceMonths });
  return promise;
}

const money = (n) => (n == null ? 'a loan' : n >= 1e6 ? `$${(n / 1e6).toFixed(n % 1e6 ? 2 : 0).replace(/\.?0+$/, '')}M` : `$${Math.round(n / 1000)}K`);

/** One deal as an activity-evidence item (strongest kind: a dated funded loan). */
export function dealEvidence(d) {
  return {
    kind: 'funded_deal', source: 'privatelenderlink', url: d.url, date: d.date, amount: d.amount, city: d.city, state: d.state,
    loanType: d.loanType, propertyType: d.propertyType,
    detail: `funded ${money(d.amount)}${d.loanType ? ` ${d.loanType.toLowerCase()}` : ''} loan${d.propertyType ? ` (${d.propertyType})` : ''} in ${[d.city, d.state].filter(Boolean).join(', ') || 'an undisclosed place'} on ${d.date}`,
  };
}

/** Raw entry for one funder from its deals (newest first): activity count + every deal as evidence. */
export function funderEntry(deals, { since, now = new Date(), regionState = null, profile = null } = {}) {
  const top = deals[0];
  const in90 = deals.filter((d) => (new Date(now) - new Date(`${d.date}T00:00:00Z`)) / 86400000 <= 90).length;
  const states = [...new Set(deals.map((d) => d.state).filter(Boolean))];
  return {
    company: profile?.name || top.funder,
    aliases: profile?.name && profile.name !== top.funder ? [top.funder] : [],
    website: profile?.website || null,
    phone: profile?.phone ? { value: profile.phone, source: 'privatelenderlink', url: top.funderProfileUrl } : null,
    hq: profile?.hq?.city || profile?.hq?.state ? profile.hq : undefined,
    sourceProfileUrl: top.funderProfileUrl || undefined,
    discoveredFrom: { source: SOURCE, url: top.url, detail: `${deals.length} funded deal${deals.length > 1 ? 's' : ''} since ${since} on PrivateLenderLink; latest ${dealEvidence(top).detail}`.slice(0, 300) },
    activity: {
      loans: deals.length, period: `funded deals since ${since}`, source: 'privatelenderlink', url: top.url,
      scope: `funded-deal pages on PrivateLenderLink (${states.join('/') || 'states not shown'})`, state: top.state, lastLoan: top.date, last90: in90,
    },
    activityEvidence: deals.map(dealEvidence),
    products: productsFromText(deals.map((d) => `${d.loanType || ''} ${d.title || ''}`).join(' ')),
    regionState: regionState || undefined,
  };
}

/**
 * Yields one raw entry per funder with a deal in the given states (all its deals in the window as evidence).
 * profiles: read the funder's PLL profile for website / phone / HQ (cached; cap maxProfiles).
 */
export async function* discoverPllDeals({ states, fetcher, log, sinceMonths = 24, now = new Date(), profiles = true, maxProfiles = 300 }) {
  const idx = await loadPllDeals({ fetcher, log, sinceMonths, now });
  const wanted = new Set(states.map((s) => s.abbr));
  let n = 0;
  for (const deals of idx.byFunder.values()) {
    const local = deals.find((d) => wanted.has(d.state));
    if (!local) continue;
    let profile = null;
    if (profiles && deals[0].funderProfileUrl && n++ < maxProfiles) {
      const p = await fetcher.get(deals[0].funderProfileUrl);
      profile = p ? parsePllProfile(p.html, deals[0].funderProfileUrl) : null;
      if (profile && !profile.name) profile = null;
    }
    yield funderEntry(deals, { since: idx.since, now, regionState: local.state, profile });
  }
}
