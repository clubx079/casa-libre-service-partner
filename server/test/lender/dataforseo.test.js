// DataForSEO Labs: parsing, evidence text, config guard and the paid limits (fake fetch, no network).
import { describe, it, expect, beforeEach } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
process.env.LENDER_CACHE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'cache', `test-dfs-${process.pid}`);
const { parseDataForSeo, dataForSeoEvidence, lookupDataForSeo } = await import('../../src/lender/signals/dataforseo.js');
const { _resetPaid } = await import('../../src/paid/index.js');

const overview = (paidCount = 0) => ({ tasks: [{ status_code: 20000, cost: 0.01212, result: [{ items: [{ metrics: {
  organic: { pos_1: 1, pos_2_3: 0, pos_4_10: 1, etv: 46.9, count: 35, estimated_paid_traffic_cost: 797.4 },
  paid: { etv: paidCount ? 120 : 0, count: paidCount, estimated_paid_traffic_cost: paidCount ? 950 : 0 },
} }] }] }] });
const ranked = { tasks: [{ status_code: 20000, cost: 0.0126, result: [{ items: [
  { keyword_data: { keyword: 'sky financial', keyword_info: { search_volume: 480 } }, ranked_serp_element: { serp_item: { rank_absolute: 20 } } },
] }] }] };

describe('DataForSEO', () => {
  beforeEach(() => _resetPaid({ settings: { dataforseo: { dailyLimit: 0.03, monthlyLimit: 10 } } }));
  it('turns the two Labs answers into traffic, ads and top keywords', () => {
    const d = parseDataForSeo(overview(), ranked);
    expect(d).toMatchObject({ ok: true, organicTraffic: 47, organicKeywords: 35, top10Keywords: 2, trafficValueUsd: 797, paidKeywords: 0, runningGoogleAds: false });
    expect(d.topKeywords[0]).toEqual({ keyword: 'sky financial', volume: 480, rank: 20 });
    expect(parseDataForSeo(overview(14), ranked)).toMatchObject({ runningGoogleAds: true, paidKeywords: 14, paidSpendUsd: 950 });
    expect(dataForSeoEvidence(d)).toMatch(/~47 visits\/month from Google .*Google Ads: none found; top keywords: "sky financial" #20/);
  });
  it('reports a failed task instead of numbers', () => {
    expect(parseDataForSeo({ tasks: [{ status_code: 40200, status_message: 'Payment Required.' }] }, null)).toEqual({ ok: false, error: 'Payment Required.' });
  });
  it('skips cleanly without credentials, stops at the daily limit and never buys a domain twice', async () => {
    expect(await lookupDataForSeo('x.com', { env: {} })).toMatchObject({ ok: false, skipped: expect.stringMatching(/not configured/) });
    let calls = 0;
    const fetchImpl = async (url) => { calls++; return { json: async () => (/ranked_keywords/.test(url) ? ranked : overview()) }; };
    const env = { DATAFORSEO_LOGIN: 'l', DATAFORSEO_PASSWORD: 'p' };
    const a = await lookupDataForSeo(`a-${process.pid}.com`, { env, fetchImpl });
    expect(a).toMatchObject({ ok: true, organicTraffic: 47 });
    const b = await lookupDataForSeo(`b-${process.pid}.com`, { env, fetchImpl });
    expect(b).toMatchObject({ ok: false, skipped: expect.stringMatching(/daily limit reached/) });
    expect(calls).toBe(2);
    expect(await lookupDataForSeo(`a-${process.pid}.com`, { env, fetchImpl })).toMatchObject({ ok: true }); // cached, no new call
    expect(calls).toBe(2);
  });
});
