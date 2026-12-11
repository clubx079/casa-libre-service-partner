// "Is this lender running Google Ads?"
// (a) Google Ads Transparency Center page for the domain, US region, read with the Playwright browser
//     (public page, no API key). We read the page's own SearchCreatives response for ad dates and
//     the visible "N ads" count.
// (b) The site's own tags: a Google Ads conversion tag (AW-…) means a Google Ads account exists.
// (c) Brand-name Google search for a "Sponsored" result: NOT used — google.com/search sends our
//     headless browser to the /sorry captcha on the first request (tested 2026-12-10).
import { newContext } from '../../browser.js';
import { cached, politeWait, sleep, net } from './cache.js';

export const ATC_URL = (domain) => `https://adstransparency.google.com/?region=US&domain=${encodeURIComponent(domain)}`;
const RECENT_DAYS = 30; // "running" = an ad was shown in the US within this many days

const toIso = (secs) => (secs ? new Date(Number(secs) * 1000).toISOString().slice(0, 10) : null);

/** Pure: parse the SearchCreatives RPC JSON body. */
export function parseSearchCreatives(body) {
  let j;
  try { j = typeof body === 'string' ? JSON.parse(body) : body; } catch { return null; }
  if (!j || typeof j !== 'object') return null;
  const list = Array.isArray(j['1']) ? j['1'] : [];
  let first = null; let last = null;
  const advertisers = new Set();
  for (const c of list) {
    const f = Number(c?.['6']?.['1']) || null;
    const l = Number(c?.['7']?.['1']) || null;
    if (f && (!first || f < first)) first = f;
    if (l && (!last || l > last)) last = l;
    if (c?.['12']) advertisers.add(String(c['12']));
  }
  // Last-shown day of every ad on the page: how many ran in the last 30 days is counted in combineAds().
  const lastShownDays = list.map((c) => toIso(Number(c?.['7']?.['1']) || null)).filter(Boolean);
  return { creativesOnPage: list.length, firstShown: toIso(first), lastShown: toIso(last), advertisers: [...advertisers], lastShownDays };
}

/**
 * Pure: live ads in the last 30 days, from the per-ad last-shown days of the Transparency Center page.
 * The page lists the first ~40 ads only: when every listed ad is live and the total is bigger, the count
 * is a lower bound (atLeast). Returns { count, atLeast } or null when the page gave no per-ad dates.
 */
export function liveAdsLast30(atc, { now = new Date(), total = null } = {}) {
  const days = atc?.rpc?.lastShownDays;
  if (total === 0) return { count: 0, atLeast: false };
  if (!Array.isArray(days) || !days.length) return null;
  const live = days.filter((d) => (now - new Date(d)) / 86400000 <= RECENT_DAYS).length;
  return { count: live, atLeast: live === days.length && total != null && total > days.length };
}

/** Pure: read the "N ads" / "No ads found" line of the rendered page text. */
export function parseAdsCountText(text) {
  const t = String(text || '');
  if (/no ads found/i.test(t)) return { count: 0, approx: false, label: '0 ads' };
  const m = t.match(/(^|\n)\s*(~)?\s*([\d,.]+)\s*([KkMm])?\+?\s+ads?\s*(\n|$)/);
  if (!m) return null;
  let n = Number(m[3].replace(/,/g, ''));
  if (m[4]) n *= /k/i.test(m[4]) ? 1000 : 1_000_000;
  return { count: Math.round(n), approx: Boolean(m[2]), label: `${m[2] || ''}${m[3]}${m[4] || ''} ads`.trim() };
}

async function readTransparencyOnce(domain) {
  const ctx = await newContext();
  try {
    await ctx.route('**/*', (r) => (['image', 'media', 'font'].includes(r.request().resourceType()) ? r.abort() : r.continue()));
    const page = await ctx.newPage();
    let rpcBody = null;
    page.on('response', async (res) => {
      if (/SearchService\/SearchCreatives/.test(res.url())) { const b = await res.text().catch(() => null); if (b != null) rpcBody = b; }
    });
    await page.goto(ATC_URL(domain), { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => /\n\s*~?[\d,.]+[KkMm]?\+?\s+ads?\s*\n|No ads found/i.test(document.body?.innerText || ''), null, { timeout: 25000 }).catch(() => {});
    for (let i = 0; i < 10 && rpcBody == null; i++) await page.waitForTimeout(500);
    const text = await page.evaluate(() => document.body?.innerText || '');
    if (/unusual traffic|recaptcha|sorry\/index/i.test(text + page.url())) return { ok: false, error: 'captcha' };
    const count = parseAdsCountText(text);
    const rpc = rpcBody != null ? parseSearchCreatives(rpcBody) : null;
    if (!count && !rpc) return { ok: false, error: 'page did not show an ads count' };
    return { ok: true, count, rpc };
  } finally {
    await ctx.close().catch(() => {});
  }
}

/** Transparency Center facts for a domain (US). Cached 7 days; failures are not cached. */
export async function checkAdsTransparency(domain) {
  if (!domain) return { ok: false, error: 'no domain' };
  return cached('atc', `US|${domain}`, 7, async () => {
    if (net.offline) return { ok: false, error: 'offline' };
    let last = { ok: false, error: 'not run' };
    for (const backoff of [0, 15000]) {
      if (backoff) await sleep(backoff);
      await politeWait('adstransparency.google.com', 6000);
      last = await readTransparencyOnce(domain).catch((e) => ({ ok: false, error: e.message.split('\n')[0].slice(0, 160) }));
      if (last.ok || last.error === 'captcha') break;
    }
    return { ...last, checkedAt: new Date().toISOString() };
  }, (v) => v?.ok);
}

/**
 * Pure: ad activity summary from Transparency Center facts: { adsCount, firstShown, lastShown, daysActive,
 * live30d, live30dAtLeast, source, url }. daysActive = days from the first to the last time any ad was shown
 * (both included), over the ads the page listed. null when the Transparency Center was not read.
 */
export function adActivity(g) {
  if (!g || g.basis !== 'transparency_center') return null;
  const days = g.firstShown && g.lastShown ? Math.round((new Date(g.lastShown) - new Date(g.firstShown)) / 86400000) + 1 : null;
  return { adsCount: g.adCount ?? null, firstShown: g.firstShown || null, lastShown: g.lastShown || null, daysActive: days != null && days > 0 ? days : null,
    live30d: g.liveAds30d ?? null, live30dAtLeast: Boolean(g.liveAds30dAtLeast), source: 'Google Ads Transparency Center (US)', url: g.url || null };
}

/**
 * Pure: combine Transparency Center result + site tags into signals.googleAds.
 * atc: { ok, count:{count,approx,label}, rpc:{lastShown,firstShown,advertisers} }; tags: signals.tags
 */
export function combineAds(domain, atc, tags, { now = new Date() } = {}) {
  const url = domain ? ATC_URL(domain) : null;
  const aw = tags?.googleAds && tags.googleAds !== false ? tags.googleAds : null;
  const tagNote = aw ? ` Site has a Google Ads tag (${aw === 'conversion-tag' ? 'conversion tag' : aw}).` : tags && tags.googleAds === false ? ' No Google Ads tag on the site.' : '';
  // liveAds30d: ads shown in the last 30 days (null = not known); liveAds30dAtLeast: the count is a lower bound.
  const base = { url, adCount: null, lastShown: null, firstShown: null, advertisers: [], adsTag: aw, basis: null, recentlyRan: null, liveAds30d: null, liveAds30dAtLeast: false };
  if (atc?.ok) {
    const n = atc.count?.count ?? (atc.rpc?.creativesOnPage || 0);
    const last = atc.rpc?.lastShown || null;
    const ageDays = last ? Math.floor((now - new Date(last)) / 86400000) : null;
    const live = liveAdsLast30(atc, { now, total: n });
    const facts = { ...base, adCount: n, lastShown: last, firstShown: atc.rpc?.firstShown || null, advertisers: atc.rpc?.advertisers || [], basis: 'transparency_center',
      liveAds30d: live ? live.count : ageDays != null && ageDays > RECENT_DAYS ? 0 : null, liveAds30dAtLeast: Boolean(live?.atLeast) };
    facts.adActivity = adActivity(facts);
    if (n > 0) {
      const recent = ageDays == null ? true : ageDays <= RECENT_DAYS;
      const who = facts.advertisers.length ? ` by ${facts.advertisers.slice(0, 3).join(', ')}` : '';
      return {
        ...facts,
        running: recent,
        recentlyRan: !recent,
        evidence: `Google Ads Transparency Center (US): ${atc.count?.label || n + ' ads'} pointing to ${domain}${who}${last ? `, last shown ${last}` : ''}${recent ? (facts.liveAds30d != null ? `; ${facts.liveAds30dAtLeast ? 'at least ' : ''}${facts.liveAds30d} shown in the last ${RECENT_DAYS} days` : '') : ` (none in the last ${RECENT_DAYS} days)`}.${tagNote}`,
      };
    }
    return {
      ...facts,
      running: false,
      recentlyRan: false,
      evidence: `Google Ads Transparency Center (US): 0 ads pointing to ${domain}.${tagNote}${aw ? ' The tag means a Google Ads account exists (past ads or tracking only).' : ''}`,
    };
  }
  if (aw) {
    return { ...base, running: true, basis: 'site_tag', evidence: `Transparency Center not readable (${atc?.error || 'not checked'}); site has a Google Ads tag (${aw}), so it runs or recently ran Google Ads.` };
  }
  return { ...base, running: null, basis: null, evidence: `Unknown: Transparency Center not readable (${atc?.error || 'not checked'})${tags ? '' : ' and site tags not read'}.${tagNote}` };
}
