// DataForSEO (paid, approved): Google US traffic estimate, Google Ads activity and the keywords a lender ranks for.
// Two DataForSEO Labs "live" calls per domain (~US$0.012 each, Dec 2026):
//  - domain_rank_overview: organic etv (estimated monthly clicks from Google), keyword count, the value of that traffic
//    in ad spend (estimated_paid_traffic_cost), and paid metrics (keywords the domain bids on in Google Ads).
//  - ranked_keywords (limit 5, by search volume): the top keywords it ranks for, with position.
// Credentials: DATAFORSEO_LOGIN + DATAFORSEO_PASSWORD (API login/password from app.dataforseo.com/api-access).
// Bought only for good leads (see src/paid/gate.js, called from src/lender/paidSignals.js after rescoring). Answers are
// kept 30 days per domain in the Lead Finder DB (survives deploys); spend counts against the daily and monthly limits
// set on the admin "Paid APIs" page (src/paid).
import { net } from './cache.js';
import { allowSpend, paidCacheGet, paidCacheSet, recordSpend } from '../../paid/index.js';

const API = 'https://api.dataforseo.com/v3/dataforseo_labs/google';
const COST_PER_CALL = 0.0125;

export const dataForSeoConfigured = (env = process.env) => Boolean(env.DATAFORSEO_LOGIN && env.DATAFORSEO_PASSWORD);

const round = (v) => (Number.isFinite(v) ? Math.round(v) : null);

/** Pure: two Labs responses -> one summary. Exported for tests. */
export function parseDataForSeo(overview, ranked) {
  const t = overview?.tasks?.[0];
  if (!t || t.status_code !== 20000) return { ok: false, error: t?.status_message || overview?.status_message || 'no answer' };
  const m = t.result?.[0]?.items?.[0]?.metrics || {};
  const o = m.organic || {}; const p = m.paid || {};
  const rk = ranked?.tasks?.[0]?.status_code === 20000 ? ranked.tasks[0].result?.[0]?.items || [] : [];
  const topKeywords = rk.map((x) => ({
    keyword: x.keyword_data?.keyword || null,
    volume: x.keyword_data?.keyword_info?.search_volume ?? null,
    rank: x.ranked_serp_element?.serp_item?.rank_absolute ?? null,
  })).filter((k) => k.keyword);
  const paidKeywords = p.count ?? 0;
  return {
    ok: true,
    organicTraffic: round(o.etv ?? 0),                  // estimated monthly visits from Google organic results
    organicKeywords: o.count ?? 0,                       // keywords it ranks for in the top 100
    top10Keywords: (o.pos_1 ?? 0) + (o.pos_2_3 ?? 0) + (o.pos_4_10 ?? 0),
    trafficValueUsd: round(o.estimated_paid_traffic_cost ?? 0), // what that organic traffic would cost in Google Ads per month
    paidKeywords,                                        // keywords it bids on in Google Ads (DataForSEO's ad SERP database)
    paidTraffic: round(p.etv ?? 0),
    paidSpendUsd: round(p.estimated_paid_traffic_cost ?? 0),
    runningGoogleAds: paidKeywords > 0,
    topKeywords,
    cost: (t.cost || 0) + (ranked?.tasks?.[0]?.cost || 0),
  };
}

/** One-line evidence for the research trail / CSV. */
export function dataForSeoEvidence(d) {
  if (!d?.ok) return `DataForSEO: ${d?.error || 'not checked'}`;
  const kw = d.topKeywords.length ? `; top keywords: ${d.topKeywords.map((k) => `"${k.keyword}" #${k.rank ?? '?'}`).join(', ')}` : '';
  return `~${d.organicTraffic.toLocaleString('en-US')} visits/month from Google (${d.organicKeywords} keywords, ${d.top10Keywords} in the top 10), `
    + `worth ~US$${d.trafficValueUsd.toLocaleString('en-US')}/month in ads; Google Ads: ${d.runningGoogleAds ? `yes, ${d.paidKeywords} paid keywords (~US$${d.paidSpendUsd.toLocaleString('en-US')}/month)` : 'none found'}${kw}`;
}

/**
 * Look a domain up (kept 30 days). Returns the parseDataForSeo() summary + { checkedAt, source }, or
 * { ok:false, skipped } when not configured / over a limit / offline.
 * opts: { env, fetchImpl }
 */
export async function lookupDataForSeo(domain, opts = {}) {
  const env = opts.env || process.env;
  if (!domain) return { ok: false, skipped: 'no domain' };
  if (!dataForSeoConfigured(env)) return { ok: false, skipped: 'DataForSEO not configured (DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD)' };
  if (net.offline && !opts.fetchImpl) return { ok: false, skipped: 'offline' };
  const fetchImpl = opts.fetchImpl || fetch;
  const auth = `Basic ${Buffer.from(`${env.DATAFORSEO_LOGIN}:${env.DATAFORSEO_PASSWORD}`).toString('base64')}`;
  const post = async (path, task) => {
    const res = await fetchImpl(`${API}/${path}/live`, { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify([task]) });
    return res.json();
  };
  const key = domain.toLowerCase();
  const hit = await paidCacheGet('dataforseo', key, 30);
  if (hit?.ok) return { ...hit, cached: true };
  const allow = await allowSpend('dataforseo', 2 * COST_PER_CALL);
  if (!allow.ok) return { ok: false, skipped: allow.reason };
  const base = { target: domain, location_code: 2840, language_code: 'en' };
  try {
    const [overview, ranked] = await Promise.all([
      post('domain_rank_overview', base),
      post('ranked_keywords', { ...base, limit: 5, order_by: ['keyword_data.keyword_info.search_volume,desc'] }),
    ]);
    const out = { ...parseDataForSeo(overview, ranked), checkedAt: new Date().toISOString(), source: 'DataForSEO Labs (Google, United States)' };
    const cost = out.cost || 2 * COST_PER_CALL;
    recordSpend('dataforseo', { calls: 2, costUsd: cost });
    if (out.ok) await paidCacheSet('dataforseo', key, out, cost);
    return out;
  } catch (e) {
    recordSpend('dataforseo', { calls: 2, costUsd: 2 * COST_PER_CALL });
    return { ok: false, error: `DataForSEO request failed: ${e.message}` };
  }
}
