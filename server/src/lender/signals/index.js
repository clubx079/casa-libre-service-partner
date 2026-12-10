// Signals stage (builder B): fills lender.signals = { googleAds, tags, gbp, traffic, site }.
// Every signal keeps its evidence text + source URL. Network failures become lender.notes entries.
import * as cheerio from 'cheerio';
import { companyNames } from '../../enrich/website.js';
import { pageText } from '../../extract.js';
import { rootDomainOf } from '../schema.js';
import { fetchSitePages, analyzeSite, render } from './site.js';
import { collectTags } from './tags.js';
import { checkAdsTransparency, combineAds } from './googleAds.js';
import { findGbp } from './gbp.js';
import { collectTraffic } from './traffic.js';

export { analyzeSite } from './site.js';
export { detectTags } from './tags.js';
export { combineAds, parseSearchCreatives, parseAdsCountText } from './googleAds.js';
export { matchGbp, nameSimilarity } from './gbp.js';
export { trafficTier, TIER_RULES } from './traffic.js';

function guessCompany(homeHtml) {
  try {
    const $ = cheerio.load(homeHtml);
    const names = companyNames($, pageText(homeHtml));
    return names.find((n) => !/home|welcome|hard money|private lend|loans?$/i.test(n)) || names[0] || null;
  } catch { return null; }
}

/**
 * collectSignals(lender, opts?) -> same lender with lender.signals filled.
 * opts: { skip?: Array<'ads'|'gbp'|'traffic'>, onLog?: (msg) => void }
 */
export async function collectSignals(lender, opts = {}) {
  const skip = new Set(opts.skip || []);
  const log = opts.onLog || (() => {});
  lender.notes = lender.notes || [];
  lender.signals = lender.signals || {};
  if (!lender.domain && lender.website) lender.domain = rootDomainOf(lender.website);
  const domain = lender.domain;
  if (!domain) {
    lender.notes.push('signals: no domain/website, signals skipped');
    lender.stages = { ...(lender.stages || {}), signals: new Date().toISOString() };
    return lender;
  }
  const step = async (name, fn) => {
    try { return await fn(); } catch (e) { lender.notes.push(`signals: ${name} failed: ${String(e.message || e).split('\n')[0].slice(0, 160)}`); log(`${domain} ${name} failed: ${e.message}`); return undefined; }
  };

  // 1. site
  const fetched = await step('site', () => fetchSitePages(lender));
  let site = analyzeSite(fetched || {});
  // No phone in the static HTML: the header may be built by JS. Check the rendered homepage once.
  const homePage = fetched?.pages?.find((p) => p.kind === 'home');
  if (site.reachable && site.hasPhone === false && homePage && !homePage.rendered) {
    const r = await step('render home', () => render(homePage.url));
    if (r?.html) {
      // Added as an extra page: platform/viewport/text checks stay on the static homepage.
      const withRendered = { ...fetched, pages: [...fetched.pages, { kind: 'home_rendered', url: r.url, requested: homePage.url, status: 200, html: r.html, rendered: true }] };
      const again = analyzeSite(withRendered);
      if (again.reachable) site = again;
    }
  }
  lender.signals.site = site;
  if (site.reachable === false) lender.notes.push(`signals: site unreachable (${site.evidence})`);
  if (site.reachable == null) lender.notes.push(`signals: site not checked (${site.evidence})`);

  // 2. tags
  const tagPages = site.reachable ? (fetched?.pages || []).filter((p) => p.kind === 'home' || p.kind === 'contact') : [];
  const tags = await step('tags', () => collectTags(tagPages));
  if (tags) lender.signals.tags = tags;

  // 3. Google Ads
  if (!skip.has('ads')) {
    const atc = await step('ads transparency', () => checkAdsTransparency(domain));
    lender.signals.googleAds = combineAds(domain, atc, site.reachable ? tags : null);
    if (atc && !atc.ok) lender.notes.push(`signals: ads transparency not readable (${atc.error})`);
  }

  // 4. Google Business Profile
  if (!skip.has('gbp')) {
    const home = fetched?.pages?.find((p) => p.kind === 'home');
    const company = lender.company || (home ? guessCompany(home.html) : null);
    const phones = [...(lender.contacts?.business?.phones || []).map((p) => p.e164 || p.value), ...(site.phones || []).map((p) => p.e164)];
    const r = await step('gbp', () => findGbp({ ...lender, company }, { phones, onLog: log }));
    if (r) {
      lender.signals.gbp = r.failed ? null : r.gbp;
      lender.signals.gbpChecked = !r.failed; // true = Maps was searched; gbp null then means "no matching profile"
      lender.signals.gbpEvidence = r.evidence;
      if (r.failed) lender.notes.push(`signals: gbp not checked (${r.evidence})`);
      if (r.altWebsites?.length) {
        lender.signals.gbpAltWebsites = r.altWebsites;
        lender.notes.push(`signals: Google Maps lists "${company}" with website ${r.altWebsites.join(', ')} (not ${domain}) - check the lender's real domain`);
      }
    }
  }

  // 5. traffic tier
  if (!skip.has('traffic')) {
    const t = await step('traffic', () => collectTraffic(lender, { siteUrl: site.url || null, reachable: site.reachable }));
    if (t) lender.signals.traffic = t;
  }

  lender.stages = { ...(lender.stages || {}), signals: new Date().toISOString() };
  return lender;
}
