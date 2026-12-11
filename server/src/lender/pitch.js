// Per-lead pitch for the sales rep: an opener line and a numbered "what to pitch" list.
// Built ONLY from facts the engine observed on this lead (site check, tags, Google Ads Transparency Center,
// Google profile, sitemap, /llms.txt). A gap we did not observe is never claimed: unknown = left out.
// Each gap maps to the part of our system that fixes it. Wording follows the sales team's call sheets
// (master-2026-12-10.csv: pitch_opener / pitch_gaps). Pure; the score stage writes lender.pitch.
// No imports: the browser (lead detail page) uses pitchGapsText too.

/** A homepage that takes this long to download counts as slow ("dated website"). */
export const SLOW_SECONDS = 3;

/** What we sell against each gap (edit the copy here). */
export const OFFERS = {
  application: 'our multi-step loan form captures every request, including partial ones',
  noAds: 'we run DSCR and fix & flip campaigns from $50/day with weekly reports',
  adsRunning: "we'd send that traffic to a multi-step loan form and report cost per loan request",
  reviews: 'automated Google review requests to past borrowers',
  dated: 'new SEO site built to turn visitors into loan requests',
  thin: 'a page for every loan program, all 50 states and key cities, plus guides',
  llms: "an llms.txt and AI-ready pages; our first client's inquiries came mostly from ChatGPT and Google search",
  chat: 'our AI texting agent answers new leads within seconds, day or night',
  analytics: 'portal reporting shows where every lead came from',
};

export const PITCH_RULES = { thinPages: 40, fewReviews: 25, staleYears: 2, slowSeconds: SLOW_SECONDS, openerGaps: 3 };

const BUILDER_NAME = {
  wix: 'Wix', squarespace: 'Squarespace', godaddy: 'GoDaddy builder', weebly: 'Weebly', duda: 'Duda', site123: 'SITE123',
  jimdo: 'Jimdo', google_sites: 'Google Sites', gohighlevel: 'GoHighLevel',
};
// Chat / instant-reply tools: any of them on the site means we do not claim "no chat".
const CHAT_TOOLS = new Set(['intercom', 'drift', 'tawk', 'livechat', 'zendesk_chat', 'podium', 'birdeye', 'gohighlevel', 'hubspot',
  'tidio', 'crisp', 'smartsupp', 'olark', 'zoho_salesiq', 'freshchat', 'fb_chat', 'chatbot']);
const ANALYTICS_TOOLS = new Set(['segment', 'hotjar', 'ms_clarity', 'hubspot', 'ua']);

const has = (v) => v !== null && v !== undefined;
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/**
 * Pure: the observed gaps, best pitch first. Returns [{ key, fact, offer, source, url }].
 * opts.now: Date (for the copyright-age rule).
 */
export function pitchGaps(lender, { now = new Date(), rules = PITCH_RULES } = {}) {
  const s = lender?.signals || {};
  const site = s.site || {};
  const tags = s.tags || {};
  const ads = s.googleAds || {};
  const t = s.traffic || {};
  const siteOk = site.reachable === true;
  const tagsRead = siteOk && Boolean(tags.ids);
  const other = tags.other || [];
  const gaps = [];
  const add = (key, fact, offer, source, url = null) => gaps.push({ key, fact, offer, source, url });

  // 1. Loan application
  if (siteOk && site.hasApply === false) {
    add('application', `no online loan application (${site.hasForm ? 'contact form/phone only' : 'phone/email only'})`, OFFERS.application, 'site check', site.url || null);
  }
  // 2. Google Ads (Transparency Center first; the site's own tag only when the Center was not readable)
  if (ads.running === true && ads.basis === 'transparency_center') {
    const n = has(ads.liveAds30d) && ads.liveAds30d > 0 ? `${ads.liveAds30dAtLeast ? 'at least ' : ''}${ads.liveAds30d} ads in the last 30 days` : ads.lastShown ? `last ad shown ${ads.lastShown}` : 'ads in the last 30 days';
    add('ads', `already paying for Google Ads (${n})`, OFFERS.adsRunning, 'Google Ads Transparency Center', ads.url || null);
  } else if (ads.running === true && ads.basis === 'site_tag') {
    add('ads', 'Google Ads set up on the site (Ads tag found; live ads not checked)', OFFERS.adsRunning, 'site tags', tags.url || null);
  } else if (ads.running === false && ads.recentlyRan) {
    add('ads', 'ran Google Ads before but none in the last 30 days', OFFERS.noAds, 'Google Ads Transparency Center', ads.url || null);
  } else if (ads.running === false) {
    add('ads', 'no Google Ads', OFFERS.noAds, 'Google Ads Transparency Center', ads.url || null);
  } else if (!has(ads.running) && tagsRead && tags.googleAds === false) {
    add('ads', 'no Google Ads found (no Ads tag on the site; live ads not checked)', OFFERS.noAds, 'site tags', tags.url || null);
  }
  // 3. Reviews: only with a real Google review count.
  const reviews = s.gbp && Number.isFinite(Number(s.gbp.reviews)) && s.gbp.reviews !== null ? Number(s.gbp.reviews) : null;
  if (reviews !== null && reviews < rules.fewReviews) {
    add('reviews', reviews === 0 ? 'no Google reviews yet' : `only ${reviews} Google review${reviews === 1 ? '' : 's'}`, OFFERS.reviews, 'Google Maps profile', s.gbp.url || null);
  }
  // 4. Dated website
  if (siteOk) {
    const why = [];
    if (site.copyrightYear && site.copyrightYear <= now.getFullYear() - rules.staleYears) why.push(`© ${site.copyrightYear}`);
    if (site.builder && BUILDER_NAME[site.platform]) why.push(`${BUILDER_NAME[site.platform]} template`);
    if (has(site.loadSeconds) && site.loadSeconds >= rules.slowSeconds) why.push(`slow (${site.loadSeconds}s to load)`);
    if (site.mobileViewport === false) why.push('not mobile-ready');
    if (site.https === false) why.push('no HTTPS');
    if ((site.issues || []).some((i) => /placeholder text/.test(i))) why.push('placeholder text on the homepage');
    if (why.length) add('dated', `dated website (${why.join(', ')})`, OFFERS.dated, 'site check', site.url || null);
  }
  // 5. Thin site (pages counted from the sitemap)
  if (siteOk && Number(t.sitemapUrls) > 0 && t.sitemapUrls < rules.thinPages) {
    add('thin', `thin content (${t.sitemapUrls} page${t.sitemapUrls === 1 ? '' : 's'})`, OFFERS.thin, 'sitemap', null);
  }
  // 6. AI assistants
  if (siteOk && site.llmsTxt === false) {
    add('llms', 'not set up for ChatGPT and other AI assistants (no llms.txt)', OFFERS.llms, '/llms.txt check', site.llmsTxtUrl || null);
  }
  // 7. Chat / instant reply (tags read, no chat tool, no WhatsApp button)
  const whatsapp = (lender?.contacts?.business?.whatsapp || []).length > 0;
  if (tagsRead && !other.some((o) => CHAT_TOOLS.has(o)) && !whatsapp) {
    add('chat', 'no chat or instant reply on the site', OFFERS.chat, 'site tags', tags.url || null);
  }
  // 8. Analytics
  if (tagsRead && !tags.ga4 && !tags.gtm && !(tags.ids.ua || []).length && !other.some((o) => ANALYTICS_TOOLS.has(o))) {
    add('analytics', 'no analytics on the site', OFFERS.analytics, 'site tags', tags.url || null);
  }
  return gaps;
}

/** First name of the decision maker, when we have one. */
function firstName(lender) {
  const dm = lender?.decisionMaker;
  if (!dm?.name) return null;
  const f = dm.firstName || String(dm.name).trim().split(/\s+/)[0];
  return /^[A-Za-z][A-Za-z'.-]+$/.test(f || '') ? f : null;
}

/**
 * Pure: { opener, gaps } for a lender. opener = "Dave, I looked at Prime Funding Group's online presence and
 * saw: a; b; c." (first three gaps). No observed gap -> { opener: null, gaps: [] }.
 */
export function buildPitch(lender, opts = {}) {
  const gaps = pitchGaps(lender, opts);
  if (!gaps.length) return { opener: null, gaps: [] };
  const company = lender.company || lender.domain || 'your company';
  const who = firstName(lender);
  const saw = gaps.slice(0, PITCH_RULES.openerGaps).map((g) => g.fact).join('; ');
  const opener = `${who ? `${who}, I` : 'I'} looked at ${company}'s online presence and saw: ${saw}.`;
  return { opener, gaps };
}

/** "1. No Google Ads: we run ... | 2. ..." (the CSV / call-sheet form). */
export function pitchGapsText(pitch) {
  return (pitch?.gaps || []).map((g, i) => `${i + 1}. ${cap(g.fact)}: ${g.offer}`).join(' | ') || null;
}
