// One "does this lender market itself?" summary per lead, from signals already collected (no network):
// Google Ads (Transparency Center), Meta ads (Grok's look at the Meta Ad Library), ad pixels + call tracking on
// the site, organic search visibility (free search engine), Google reviews (company size) and how basic the site is.
// Roland's rule of thumb: a basic site, no ads and few reviews = good fit; heavy marketers / big lenders are not.
//
// verdict:
//   heavy  = 10+ live Google ads in 30 days, or 50+ ads in the Transparency Center, or paid search AND paid
//            social, or 150+ Google reviews, or paid ads running with 3+ ad pixels / call tracking tools
//   active = Google Ads or Meta ads running, or 2+ ad pixels / call tracking tools, or ranking in 2+ market
//            searches with 50+ reviews
//   light  = some marketing trace: an ad pixel or call tracking, ads that ran before, a market-search ranking,
//            10+ reviews or a blog post in the last 90 days
//   not marketing = none of the above, with at least ads OR the site's tags checked
//   null   = too little checked to say

// Tool names are the keys tags.js detectTags() puts in tags.other.
/** Ad / retargeting pixels (marketing summary; not used by scoring). */
export const AD_PIXEL_TOOLS = { bing_ads: 'Microsoft Ads (UET)', tiktok_pixel: 'TikTok pixel', x_pixel: 'X pixel', reddit_pixel: 'Reddit pixel',
  pinterest_tag: 'Pinterest tag', adroll: 'AdRoll', snap_pixel: 'Snap pixel', quora_pixel: 'Quora pixel', nextdoor_pixel: 'Nextdoor pixel',
  linkedin_ads_conversion: 'LinkedIn ads conversion' };
/** Call tracking (someone measures which ads make the phone ring). */
export const CALL_TRACKING_TOOLS = { callrail: 'CallRail', ctm_calltracking: 'CallTrackingMetrics', whatconverts: 'WhatConverts', invoca: 'Invoca',
  marchex: 'Marchex', dialogtech: 'DialogTech', ringba: 'Ringba', phonewagon: 'PhoneWagon' };

export const MARKETING_RULES = { heavyLiveAds: 10, heavyAdCount: 50, heavyReviews: 150, heavyPixels: 3, activePixels: 2, activeRankings: 2, activeReviews: 50, lightReviews: 10 };

/** Pure: ad pixels + call tracking found on the site, as display names. */
export function adPixelsOf(tags) {
  if (!tags) return [];
  const out = [];
  if (tags.googleAds) out.push(tags.googleAds === 'conversion-tag' ? 'Google Ads conversion tag' : `Google Ads tag ${tags.googleAds}`);
  if (tags.metaPixel) out.push('Meta Pixel');
  if (tags.linkedinInsight) out.push('LinkedIn Insight');
  for (const o of tags.other || []) {
    if (AD_PIXEL_TOOLS[o] && !(o === 'linkedin_ads_conversion' && tags.linkedinInsight)) out.push(AD_PIXEL_TOOLS[o]);
    if (CALL_TRACKING_TOOLS[o]) out.push(`${CALL_TRACKING_TOOLS[o]} call tracking`);
  }
  return [...new Set(out)];
}

/**
 * Pure: marketing summary from lender.signals.
 * Returns { paidSearch, paidSocial, adPixels, organicVisible, reviews, siteBasic, verdict, evidence: [..] }.
 */
export function marketingSummary(signals = {}, R = MARKETING_RULES) {
  const g = signals.googleAds || {};
  const meta = signals.metaAds || null;
  const tags = signals.tags && signals.tags.ids ? signals.tags : null;
  const org = signals.organic && signals.organic.checked ? signals.organic : null;
  const gbp = signals.gbp;
  const site = signals.site || {};
  const ev = [];

  // Search ads: Google Ads (Transparency Center / site tag), or the lender's own ad seen in the free search results (Bing / DuckDuckGo).
  const sponsored = Boolean(org?.sponsoredSeen);
  const dfs = signals.dataforseo?.ok ? signals.dataforseo : null; // DataForSEO: keywords bid on in Google Ads
  const paidSearch = g.running === true || sponsored || dfs?.runningGoogleAds ? true : g.running ?? null;
  if (sponsored) ev.push(`its own search ad seen in free search results (${org.sponsoredQueries.slice(0, 2).join(', ')})`);
  if (g.running === true) ev.push(`Google Ads running${g.adCount != null ? ` (${g.adCount} ads${g.liveAds30d != null ? `, ${g.liveAds30dAtLeast ? 'at least ' : ''}${g.liveAds30d} live in 30 days` : ''})` : ''}`);
  else if (g.running === false) ev.push(g.recentlyRan ? `no Google Ads in the last 30 days (ran before, last ${g.lastShown})` : 'no Google Ads');
  else ev.push('Google Ads unknown');

  const paidSocial = meta ? meta.running ?? null : null;
  if (paidSocial === true) ev.push(`Meta (Facebook/Instagram) ads running${meta.count != null ? ` (${meta.count})` : ''}`);
  else if (paidSocial === false) ev.push('no active Meta ads');
  else ev.push('Meta ads not checked');

  const adPixels = adPixelsOf(tags);
  if (tags) ev.push(adPixels.length ? `ad pixels / call tracking: ${adPixels.join(', ')}` : 'no ad pixels or call tracking on the site');

  const organicVisible = org ? org.rankingQueries > 0 : null;
  if (org) ev.push(`organic: ${org.rankingQueries} of ${org.moneyQueries} market searches${org.bestRank ? ` (best #${org.bestRank})` : ''}`);

  const reviews = gbp ? gbp.reviews ?? 0 : signals.gbpChecked ? 0 : null;
  if (reviews != null) ev.push(gbp ? `${reviews} Google reviews` : 'no Google Business Profile');

  const siteBasic = site.reachable ? Boolean(site.builder || site.hasForm === false || site.mobileViewport === false || site.https === false || (site.copyrightYear && site.copyrightYear <= new Date().getFullYear() - 2)) : null;
  const blogFresh = Boolean(signals.traffic?.latestBlogPost && (Date.now() - Date.parse(signals.traffic.latestBlogPost)) / 86400000 <= 90);

  let verdict = null;
  const live = g.liveAds30d ?? 0;
  const paid = paidSearch === true || paidSocial === true;
  if (live >= R.heavyLiveAds || (g.basis === 'transparency_center' && (g.adCount ?? 0) >= R.heavyAdCount) || (paidSearch === true && paidSocial === true) || (reviews ?? 0) >= R.heavyReviews || (paid && adPixels.length >= R.heavyPixels)) verdict = 'heavy';
  else if (paid || adPixels.length >= R.activePixels || ((org?.rankingQueries ?? 0) >= R.activeRankings && (reviews ?? 0) >= R.activeReviews)) verdict = 'active';
  else if (adPixels.length || g.recentlyRan || organicVisible || (reviews ?? 0) >= R.lightReviews || blogFresh) verdict = 'light';
  else if (paidSearch === false || tags) verdict = 'not marketing';
  if (blogFresh && verdict !== 'heavy') ev.push(`blog post in the last 90 days (${signals.traffic.latestBlogPost})`);
  if (siteBasic) ev.push('basic website');
  return { paidSearch, paidSocial, adPixels, organicVisible, reviews, siteBasic, verdict, evidence: ev.join('; ') };
}
