// Signals stage (builder B): fills lender.signals = { googleAds, tags, gbp, traffic, site, organic, marketing }.
// Every signal keeps its evidence text + source URL. Network failures become lender.notes entries.
// (signals.metaAds comes from the Grok bot's look at the Meta Ad Library, see grok.js.)
import * as cheerio from 'cheerio';
import { companyNames } from '../../enrich/website.js';
import { pageText } from '../../extract.js';
import { rootDomainOf } from '../schema.js';
import { fetchSitePages, analyzeSite, render, checkLlmsTxt, SLOW_SECONDS } from './site.js';
import { collectTags } from './tags.js';
import { checkAdsTransparency, combineAds } from './googleAds.js';
import { findGbp } from './gbp.js';
import { collectTraffic } from './traffic.js';
import { collectOrganic } from './organic.js';
import { marketingSummary } from './marketing.js';
import { lookupDataForSeo, dataForSeoConfigured, dataForSeoEvidence } from './dataforseo.js';
import { trace, clearTrace, TOOLS } from '../trace.js';

export { analyzeSite } from './site.js';
export { detectTags } from './tags.js';
export { combineAds, parseSearchCreatives, parseAdsCountText, adActivity } from './googleAds.js';
export { matchGbp, nameSimilarity } from './gbp.js';
export { trafficTier, TIER_RULES } from './traffic.js';
export { visitBand, BANDS as VISIT_BANDS } from './visitBands.js';
export { cruxBucket, cruxKey } from './crux.js';
export { organicQueries, rankOf, summarizeOrganic } from './organic.js';
export { marketingSummary, adPixelsOf } from './marketing.js';

function guessCompany(homeHtml) {
  try {
    const $ = cheerio.load(homeHtml);
    const names = companyNames($, pageText(homeHtml));
    return names.find((n) => !/home|welcome|hard money|private lend|loans?$/i.test(n)) || names[0] || null;
  } catch { return null; }
}

/**
 * collectSignals(lender, opts?) -> same lender with lender.signals filled.
 * opts: { skip?: Array<'ads'|'gbp'|'traffic'|'organic'>, onLog?: (msg) => void,
 *         search?: { name, search(q) } | null  (organic search helper; default = free SearXNG / ddgs, null = skip) }
 */
export async function collectSignals(lender, opts = {}) {
  const skip = new Set(opts.skip || []);
  const log = opts.onLog || (() => {});
  lender.notes = lender.notes || [];
  lender.signals = lender.signals || {};
  if (!lender.domain && lender.website) lender.domain = rootDomainOf(lender.website);
  const domain = lender.domain;
  clearTrace(lender, 'signals');
  const T = (field, layer, tool, result, detail, url) => trace(lender, { stage: 'signals', field, layer, tool, result, detail, url });
  if (!domain) {
    lender.notes.push('signals: no domain/website, signals skipped');
    for (const f of ['google_ads', 'google_profile', 'traffic', 'marketing']) T(f, 'Signals stage', TOOLS.rules, 'skipped', 'no website / domain for this lender');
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
  {
    const homeUrl = homePage?.url || site.url || lender.website || null;
    if (!fetched) T('marketing', 'Lender website pages', TOOLS.fetch, 'failed', 'could not load the site', homeUrl);
    else if (site.reachable === false) T('marketing', 'Lender website pages', TOOLS.fetch, site.parked ? 'rejected' : 'failed', site.parked ? 'domain is parked (no real site)' : `site unreachable: ${site.evidence || ''}`, homeUrl);
    else if (site.reachable == null) T('marketing', 'Lender website pages', TOOLS.fetch, 'none', `not checked: ${site.evidence || ''}`, homeUrl);
    else {
      const rendered = (fetched.pages || []).some((p) => p.kind === 'home_rendered');
      T('marketing', 'Lender website pages', TOOLS.fetch, 'found', `${(fetched.pages || []).length} page(s) read; https ${site.https ? 'yes' : 'no'}, phone on site ${site.hasPhone ? 'yes' : 'no'}, form ${site.hasForm ? 'yes' : 'no'}, apply button ${site.hasApply ? 'yes' : 'no'}, mobile ${site.mobileViewport ? 'yes' : 'no'}${site.copyrightYear ? `, copyright ${site.copyrightYear}` : ''}${site.platform ? `, built on ${site.platform}` : ''}`, homeUrl);
      if (rendered) T('marketing', 'Rendered homepage (JavaScript)', TOOLS.browser, 'found', 'static page had no phone; checked the browser-rendered page', homeUrl);
    }
  }
  // /llms.txt (the file AI assistants read): only for a site that loaded.
  if (site.reachable) {
    const llms = await step('llms.txt', () => checkLlmsTxt(site.url || homePage?.url));
    site.llmsTxt = llms ? llms.present : null;
    site.llmsTxtUrl = llms?.url || null;
    T('marketing', '/llms.txt file (for AI assistants)', TOOLS.fetch, !llms ? 'failed' : llms.present ? 'found' : llms.present === false ? 'none' : /robots/.test(llms.detail) ? 'skipped' : /refused/.test(llms.detail) ? 'blocked' : 'failed', llms?.detail || 'check errored', llms?.url || null);
    T('marketing', 'Homepage download time', TOOLS.fetch, site.loadSeconds != null ? 'found' : 'none', site.loadSeconds != null ? `${site.loadSeconds}s to download the homepage HTML${site.loadSeconds >= SLOW_SECONDS ? ' (slow)' : ''}` : 'not measured (homepage came from the browser or an older cache entry)', site.url || null);
  }
  if (site.reachable === false) lender.notes.push(`signals: site unreachable (${site.evidence})`);
  if (site.reachable == null) lender.notes.push(`signals: site not checked (${site.evidence})`);

  // 2. tags
  const tagPages = site.reachable ? (fetched?.pages || []).filter((p) => p.kind === 'home' || p.kind === 'contact') : [];
  const tags = await step('tags', () => collectTags(tagPages));
  if (tags) lender.signals.tags = tags;
  if (!tagPages.length) T('google_ads', 'Tracking tags on the site', TOOLS.fetch, 'skipped', 'site not readable');
  else if (!tags) T('google_ads', 'Tracking tags on the site', TOOLS.fetch, 'failed', 'tag scan failed');
  else T('google_ads', 'Tracking tags on the site', TOOLS.fetch, tags.googleAds ? 'found' : 'none', tags.googleAds ? `Google Ads tag present (${tags.googleAds})` : 'no Google Ads tag on home/contact pages', tagPages[0]?.url);

  // 3. Google Ads
  if (!skip.has('ads')) {
    const atc = await step('ads transparency', () => checkAdsTransparency(domain));
    lender.signals.googleAds = combineAds(domain, atc, site.reachable ? tags : null);
    if (atc && !atc.ok) lender.notes.push(`signals: ads transparency not readable (${atc.error})`);
    const ga = lender.signals.googleAds;
    if (!atc) T('google_ads', 'Google Ads Transparency Center', TOOLS.browser, 'failed', 'lookup errored', ga?.url);
    else if (!atc.ok) T('google_ads', 'Google Ads Transparency Center', TOOLS.browser, /captcha|429|blocked|unusual/i.test(atc.error || '') ? 'blocked' : 'failed', atc.error, ga?.url);
    else T('google_ads', 'Google Ads Transparency Center', TOOLS.browser, ga?.adCount > 0 ? 'found' : 'none', ga?.adCount > 0 ? `${ga.adCount} ad(s)${ga.lastShown ? `, last shown ${ga.lastShown}` : ''}` : '0 ads for this domain', ga?.url);
    const aa = ga?.adActivity;
    if (aa && aa.adsCount > 0) T('google_ads', 'Ad activity (Transparency Center dates)', TOOLS.rules, 'found', `${aa.adsCount} ad(s)${aa.firstShown ? `, first shown ${aa.firstShown}` : ''}${aa.lastShown ? `, last shown ${aa.lastShown}` : ''}${aa.daysActive ? `, ${aa.daysActive} days from first to last` : ''}${aa.live30d != null ? `, ${aa.live30dAtLeast ? 'at least ' : ''}${aa.live30d} live in the last 30 days` : ''}`, aa.url);
    T('google_ads', 'Decision', TOOLS.rules, ga?.running == null ? 'none' : ga.basis === 'transparency_center' ? 'confirmed' : 'found', ga?.evidence, ga?.url);
  }

  // 4. Google Business Profile
  if (!skip.has('gbp')) {
    const home = fetched?.pages?.find((p) => p.kind === 'home');
    const company = lender.company || (home ? guessCompany(home.html) : null);
    const phones = [...(lender.contacts?.business?.phones || []).map((p) => p.e164 || p.value), ...(site.phones || []).map((p) => p.e164)];
    const r = await step('gbp', () => findGbp({ ...lender, company }, { phones, onLog: log }));
    if (!company) T('google_profile', 'Google Maps search', TOOLS.browser, 'skipped', 'no company name to search');
    else if (!r) T('google_profile', 'Google Maps search', TOOLS.browser, 'failed', 'search errored');
    else if (r.failed) T('google_profile', 'Google Maps search', TOOLS.browser, /captcha|unusual|blocked/i.test(r.evidence || '') ? 'blocked' : 'failed', r.evidence);
    else if (r.gbp) T('google_profile', 'Google Maps search', TOOLS.browser, 'found', r.evidence || `${r.gbp.rating ?? '-'} stars, ${r.gbp.reviews ?? 0} reviews`, r.gbp.url || r.gbp.mapsUrl || null);
    else T('google_profile', 'Google Maps search', TOOLS.browser, 'none', r.evidence || `no matching profile for "${company}"`);
    if (r?.altWebsites?.length) T('google_profile', 'Website match check', TOOLS.rules, 'rejected', `Maps profile "${company}" points to ${r.altWebsites.join(', ')}, not ${domain}`);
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
    if (!t) T('traffic', 'Traffic estimate', TOOLS.rules, 'failed', 'traffic lookups errored');
    else {
      T('traffic', 'Chrome UX Report popularity (public CrUX lists)', TOOLS.fetch, !t.cruxChecked ? 'failed' : t.cruxBucket ? 'found' : 'none',
        !t.cruxChecked ? `not checked: ${t.cruxError || 'lists not readable'}` : t.cruxBucket ? `${t.cruxLabel} sites by real Chrome usage (${t.cruxOrigin}, ${t.cruxMonth})` : `not in CrUX ${t.cruxMonth || ''}: fewer real Chrome visitors than its public minimum`, t.cruxSourceUrl);
      T('traffic', 'Tranco top-sites list', TOOLS.fetch, t.trancoRank ? 'found' : 'none', t.trancoRank ? `rank ${t.trancoRank}` : 'not in the top-1M list (small site)', 'https://tranco-list.eu/');
      T('traffic', 'Common Crawl web graph', TOOLS.fetch, t.ccRank ? 'found' : t.ccInGraph === false ? 'none' : 'none', t.ccRank ? `link-popularity rank ${t.ccRank}${t.ccPercentile != null ? ` (beats ${t.ccPercentile}% of domains)` : ''}` : 'no crawled page links to the domain');
      T('traffic', 'Wayback Machine captures', TOOLS.wayback, t.waybackDays12m != null ? 'found' : 'none', t.waybackDays12m != null ? `${t.waybackDays12m} capture day(s) in 12 months${t.onlineSince ? `, online since ${t.onlineSince}` : ''}` : 'no capture data', `https://web.archive.org/web/*/${domain}`);
      T('traffic', 'Domain registration (RDAP)', TOOLS.fetch, t.domainRegistered ? 'found' : 'none', t.domainRegistered ? `registered ${t.domainRegistered}` : 'registration date not public', `https://rdap.org/domain/${domain}`);
      T('traffic', 'Decision', TOOLS.rules, t.tier ? 'found' : 'none', t.evidence);
      T('traffic', 'Estimated monthly visits band', TOOLS.rules, t.visitBand ? 'found' : 'none', t.visitBand ? `ESTIMATE ${t.visitBand} visits/month (${t.visitBandConfidence} confidence): ${t.visitBandBasis}` : `no estimate${t.visitBandBasis ? `: ${t.visitBandBasis}` : ''}`);
    }
  }

  // 6. organic search visibility (free search engine, cached per query)
  if (!skip.has('organic') && site.reachable === false) T('traffic', 'Organic search visibility (free search engine, not Google)', TOOLS.search, 'skipped', 'site does not load');
  else if (!skip.has('organic')) {
    const o = await step('organic', () => collectOrganic(lender, { search: opts.search }));
    if (o) lender.signals.organic = o;
    const layer = 'Organic search visibility (free search engine, not Google)';
    if (!o) T('traffic', layer, TOOLS.search, 'failed', 'organic search errored');
    else if (o.skipped) T('traffic', layer, TOOLS.search, /returned nothing/.test(o.skipped) ? 'failed' : 'skipped', o.skipped);
    else {
      T('traffic', layer, TOOLS.search, o.rankingQueries > 0 ? 'found' : 'none', `${o.evidence}; ${o.queries.map((q) => `"${q.q}": ${!q.checked ? 'not checked' : q.rank ? `#${q.rank}` : `not in top ${q.results}`}`).join('; ')} [${o.engine}]`);
    }
  }

  // 6b. DataForSEO (paid, approved): Google traffic estimate, Google Ads keywords, top keywords. Only when configured.
  if (!skip.has('dataforseo') && domain && site.reachable !== false && dataForSeoConfigured()) {
    const d = await step('dataforseo', () => lookupDataForSeo(domain));
    const layer = 'DataForSEO (Google traffic, Google Ads, keywords)';
    if (d?.ok) { lender.signals.dataforseo = d; T('traffic', layer, TOOLS.fetch, 'found', dataForSeoEvidence(d), 'https://app.dataforseo.com/'); }
    else if (d) T('traffic', layer, TOOLS.fetch, d.skipped ? 'skipped' : 'failed', d.skipped || d.error || 'no answer');
  }

  // 7. one marketing summary (pure, from the signals above + Grok's Meta ads answer when present)
  const m = await step('marketing summary', () => marketingSummary(lender.signals));
  if (m) {
    lender.signals.marketing = m;
    T('marketing', 'Marketing summary (ads, pixels, organic, reviews)', TOOLS.rules, m.verdict ? 'found' : 'none', `${m.verdict || 'unknown'}: ${m.evidence}`);
  }

  lender.stages = { ...(lender.stages || {}), signals: new Date().toISOString() };
  return lender;
}
