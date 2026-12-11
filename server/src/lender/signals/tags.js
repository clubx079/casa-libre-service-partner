// Marketing / analytics tags found in a lender's homepage HTML, plus the contents of its public
// Google Tag Manager container (gtm.js — the same file every visitor's browser downloads), because
// most small sites load their Google Ads / Meta tags through GTM, not in the HTML.
import { newContext } from '../../browser.js';
import { fetchText, cached, net } from './cache.js';

const uniq = (a) => [...new Set(a)];
const all = (re, s) => uniq([...String(s || '').matchAll(re)].map((m) => m[1]));

// Named tools (other[]): [name, regex]. Order = display order.
const OTHER_TOOLS = [
  ['ua', /\bUA-\d{4,10}-\d{1,4}\b/],
  ['bing_ads', /bat\.bing\.(com|net)|\buetq\b/],
  ['tiktok_pixel', /analytics\.tiktok\.com|\bttq\.load\(/],
  ['x_pixel', /static\.ads-twitter\.com|\btwq\(/],
  ['reddit_pixel', /redditstatic\.com\/ads|\brdt\(\s*['"]init/],
  ['pinterest_tag', /s\.pinimg\.com\/ct\/core\.js|\bpintrk\(/],
  ['hotjar', /static\.hotjar\.com|\bhjid\s*:/],
  ['ms_clarity', /clarity\.ms\/tag/],
  ['hubspot', /js\.hs-scripts\.com|js\.hsforms\.net|js\.hs-analytics\.net|\bhbspt\.forms/],
  ['callrail', /cdn\.callrail\.com|\bcalltrk/],
  ['ctm_calltracking', /tctm\.co|calltrackingmetrics/],
  ['whatconverts', /whatconverts\.com/],
  // More call tracking + ad pixels (detection only: MARKETING_TOOLS below is unchanged, so scoring is unchanged).
  ['invoca', /invocacdn\.com|\bInvoca(Tag)?\b/],
  ['marchex', /marchex\.io|mchxtag/],
  ['dialogtech', /dialogtech\.com|ifbyphone/],
  ['ringba', /ringba\.com/],
  ['phonewagon', /phonewagon\.com/],
  ['snap_pixel', /sc-static\.net\/scevent|\bsnaptr\(/],
  ['quora_pixel', /a\.quora\.com\/qevents|\bqp\(\s*['"]init/],
  ['nextdoor_pixel', /ads\.nextdoor\.com|\bndp\(\s*['"]init/],
  ['activecampaign', /trackcmp\.net|activehosted\.com/],
  ['mailchimp', /chimpstatic\.com|list-manage\.com/],
  ['klaviyo', /static\.klaviyo\.com/],
  ['segment', /cdn\.segment\.com/],
  ['intercom', /widget\.intercom\.io|\bIntercom\(/],
  ['drift', /js\.driftt\.com/],
  ['tawk', /embed\.tawk\.to/],
  ['livechat', /cdn\.livechatinc\.com/],
  ['zendesk_chat', /static\.zdassets\.com/],
  ['podium', /connect\.podium\.com/],
  ['birdeye', /birdeye\.com\/embed|birdeye-widget/],
  // More chat / instant-reply widgets (so the pitch never claims "no chat" on a site that has one).
  ['tidio', /code\.tidio\.co/],
  ['crisp', /client\.crisp\.chat/],
  ['smartsupp', /smartsuppchat\.com|smartsupp\.com\/loader/],
  ['olark', /static\.olark\.com/],
  ['zoho_salesiq', /salesiq\.zoho(public)?\.com/],
  ['freshchat', /wchat\.freshchat\.com|freshworks\.com\/live-chat/],
  ['fb_chat', /customerchat\.js|fb-customerchat/],
  ['chatbot', /cdn\.botpress|widget\.manychat|chatbase\.co\/embed|chatling|landbot\.io|cdn\.voiceflow|elfsight\.com\/.*chat|getbutton\.io|wati\.io/],
  ['calendly', /assets\.calendly\.com|calendly\.com\/[a-z0-9_-]+/i],
  ['gohighlevel', /leadconnectorhq\.com|msgsndr\.com|highlevel/],
  ['salesforce', /pardot\.com|pi\.pardot|force\.com\/servlet/],
  ['marketo', /munchkin\.marketo\.net/],
  ['google_optimize', /googleoptimize\.com/],
  ['adroll', /s\.adroll\.com/],
  ['linkedin_ads_conversion', /px\.ads\.linkedin\.com/],
];

/** Marketing tools that indicate a professional/paid marketing setup (used by scoring). */
export const MARKETING_TOOLS = new Set(['bing_ads', 'tiktok_pixel', 'x_pixel', 'reddit_pixel', 'pinterest_tag', 'hubspot', 'callrail',
  'ctm_calltracking', 'whatconverts', 'activecampaign', 'klaviyo', 'segment', 'salesforce', 'marketo', 'adroll', 'gohighlevel',
  'linkedin_ads_conversion', 'google_optimize']);

/** Pure: find tag ids/tools in any number of HTML/JS strings. */
export function detectTags(...sources) {
  const s = sources.filter(Boolean).join('\n');
  const aw = all(/\b(AW-\d{8,12})\b/g, s);
  const ga4 = all(/\b(G-[A-Z0-9]{8,12})\b/g, s).filter((id) => /\d/.test(id));
  const gtm = all(/\b(GTM-[A-Z0-9]{4,9})\b/g, s);
  const ua = all(/\b(UA-\d{4,10}-\d{1,4})\b/g, s);
  const adsConversion = /googleadservices\.com\/pagead\/conversion|googleads\.g\.doubleclick\.net\/pagead|google_conversion_id/.test(s);
  const metaIds = uniq([
    ...all(/fbq\(\s*['"]init['"]\s*,\s*['"](\d{8,20})['"]/g, s),
    ...all(/facebook\.com\/tr\?id=(\d{8,20})/g, s),
    ...all(/"vtp_pixelId"\s*:\s*"(\d{8,20})"/g, s),
  ]);
  const hasMeta = metaIds.length > 0 || /connect\.facebook\.net\/[^"'\s]*\/fbevents\.js|\bfbq\(\s*['"](init|track)/.test(s);
  const liIds = uniq([...all(/_linkedin_partner_id\s*=\s*["']?(\d{3,12})/g, s), ...all(/"vtp_partnerId"\s*:\s*"(\d{3,12})"/g, s)]);
  const hasLi = liIds.length > 0 || /snap\.licdn\.com\/li\.lms-analytics/.test(s);
  const other = OTHER_TOOLS.filter(([, re]) => re.test(s)).map(([name]) => name);
  return {
    googleAds: aw[0] || (adsConversion ? 'conversion-tag' : false),
    ga4: ga4[0] || false,
    gtm: gtm[0] || false,
    metaPixel: metaIds[0] || (hasMeta ? true : false),
    linkedinInsight: liIds[0] || (hasLi ? true : false),
    other,
    ids: { aw, ga4, gtm, ua, meta: metaIds, linkedin: liIds },
  };
}

/** Fetch public GTM container scripts (cached 7 days). Returns [{ id, url, body }]. */
export async function fetchGtmContainers(ids, { max = 2 } = {}) {
  const out = [];
  for (const id of (ids || []).slice(0, max)) {
    const url = `https://www.googletagmanager.com/gtm.js?id=${encodeURIComponent(id)}`;
    const r = await fetchText(url, { ns: 'gtm', maxAgeDays: 7, gapMs: 1500 });
    if (r.status === 200 && r.body) out.push({ id, url, body: r.body });
  }
  return out;
}

const TAG_HOSTS = /googletagmanager|google-analytics|googleadservices|doubleclick|googlesyndication|facebook\.(net|com)\/(tr|en_US|signals)|licdn|ads\.linkedin|hotjar|clarity\.ms|bing\.com|hs-(scripts|analytics|banner)|hsforms|callrail|segment\.(com|io)|tiktok|ads-twitter|redditstatic|pinimg|klaviyo|calendly|intercom|driftt|tawk|livechatinc|zdassets|leadconnectorhq|msgsndr|podium|birdeye|adroll|pardot|marketo|tctm|whatconverts|trackcmp|chimpstatic|invocacdn|marchex|ringba|sc-static|quora|nextdoor/i;

/**
 * Load the homepage in the browser and record every third-party tag request it makes (tags fired
 * by GTM / Segment never appear in the static HTML). Cached 7 days. Returns { url, requests, scripts } or null.
 */
export async function renderForTags(url) {
  if (net.offline || !url) return null;
  return cached('tagnet', url, 7, async () => {
    const ctx = await newContext();
    const requests = new Set();
    try {
      await ctx.route('**/*', (r) => (['image', 'media', 'font', 'stylesheet'].includes(r.request().resourceType()) ? r.abort() : r.continue()));
      const page = await ctx.newPage();
      page.on('request', (req) => { const u = req.url(); if (TAG_HOSTS.test(u) && requests.size < 300) requests.add(u.slice(0, 400)); });
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
      await page.mouse.move(400, 300).catch(() => {});
      await page.evaluate(() => window.scrollBy(0, 1200)).catch(() => {});
      await page.waitForTimeout(2500);
      const scripts = await page.evaluate(() => [...document.scripts].map((s) => s.src || s.textContent.slice(0, 3000)).join('\n')).catch(() => '');
      return { ok: true, url: page.url(), requests: [...requests], scripts: scripts.slice(0, 600000) };
    } catch (e) {
      return { ok: false, error: e.message.split('\n')[0].slice(0, 160), requests: [...requests] };
    } finally {
      await ctx.close().catch(() => {});
    }
  }, (v) => v?.ok);
}

/**
 * Tags signal from already-fetched pages. pages: [{ url, html }]. Fetches GTM containers it finds.
 * Returns the ENGINE `signals.tags` shape plus { ids, evidence, url, gtmChecked }.
 */
export async function collectTags(pages, { fetchGtm = true, render = true } = {}) {
  const ok = (pages || []).filter((p) => p?.html);
  if (!ok.length) return { googleAds: null, ga4: null, gtm: null, metaPixel: null, linkedinInsight: null, other: [], ids: null, evidence: 'site not readable', url: null, gtmChecked: [] };
  const live = render ? await renderForTags(ok[0].url).catch(() => null) : null;
  const html = ok.map((p) => p.html).concat(live?.ok ? [live.scripts, live.requests.join('\n')] : []);
  const first = detectTags(...html);
  const containers = fetchGtm && first.ids.gtm.length ? await fetchGtmContainers(first.ids.gtm) : [];
  const t = detectTags(...html, ...containers.map((c) => c.body));
  const found = [
    t.googleAds && `Google Ads ${t.googleAds === 'conversion-tag' ? 'conversion tag' : t.googleAds}`,
    t.ga4 && `GA4 ${t.ga4}`, t.ids.ua.length && `UA ${t.ids.ua[0]}`, t.gtm && `GTM ${t.gtm}`,
    t.metaPixel && 'Meta Pixel', t.linkedinInsight && 'LinkedIn Insight', ...t.other.filter((o) => o !== 'ua'),
  ].filter(Boolean);
  const where = ` (homepage HTML${live?.ok ? ' + live page requests' : ''}${containers.length ? ` + GTM container ${containers.map((c) => c.id).join(', ')}` : ''})`;
  return {
    ...t,
    evidence: found.length ? `Found: ${found.join(', ')}${where}` : `No analytics or ad tags found${where}`,
    url: ok[0].url,
    gtmChecked: containers.map((c) => c.url),
    rendered: Boolean(live?.ok),
  };
}
