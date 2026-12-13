// Paid API control (src/paid): limits, spend per run, the DB cache of bought answers, the "good lead" gate,
// DataForSEO only for good leads at rescore, MillionVerifier catch-all shortcut. Fake fetch, no network.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
process.env.LENDER_CACHE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cache', `test-paid-${process.pid}`);
const paid = await import('../src/paid/index.js');
const { leadQuality, dataForSeoGate, whyFitGate, permanentCaps } = await import('../src/paid/gate.js');
const { addPaidSignals } = await import('../src/lender/paidSignals.js');
const { verifyCandidates } = await import('../src/lender/contacts/verify.js');

/** Tiny PostgREST stand-in for the three paid tables + the usage rpc. */
function fakeDb() {
  const t = { paid_api_cache: [], paid_api_usage: [], paid_api_settings: [] };
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url); const table = u.pathname.split('/rest/v1/')[1];
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method || 'GET', table, body });
    const ok = (data) => ({ ok: true, status: 200, text: async () => (data === undefined ? '' : JSON.stringify(data)) });
    if (table === 'rpc/lg_paid_usage_add') {
      let r = t.paid_api_usage.find((x) => x.provider === body.p_provider && x.day === body.p_day);
      if (!r) t.paid_api_usage.push((r = { provider: body.p_provider, day: body.p_day, calls: 0, cost_usd: 0, skipped: 0 }));
      r.calls += body.p_calls; r.cost_usd += body.p_cost; r.skipped += body.p_skipped;
      return ok();
    }
    if ((init.method || 'GET') === 'POST') {
      const keys = table === 'paid_api_cache' ? ['provider', 'key'] : ['provider'];
      const i = t[table].findIndex((x) => keys.every((k) => x[k] === body[k]));
      if (i >= 0) t[table][i] = { ...t[table][i], ...body }; else t[table].push(body);
      return ok();
    }
    let rows = t[table] || [];
    for (const [k, v] of u.searchParams) {
      if (v.startsWith('eq.')) rows = rows.filter((r) => String(r[k]) === decodeURIComponent(v.slice(3)));
    }
    return ok(rows);
  };
  return { t, calls, fetchImpl };
}

describe('paid limits', () => {
  beforeEach(() => paid._resetPaid());
  afterEach(() => vi.unstubAllEnvs());

  it('validates the settings from the page', () => {
    expect(paid.cleanSettings('dataforseo', { dailyLimit: '3', monthlyLimit: '', grades: ['A'] }).value).toMatchObject({ dailyLimit: 3, monthlyLimit: null, grades: ['A'] });
    expect(paid.cleanSettings('dataforseo', { dailyLimit: 10, monthlyLimit: 5 }).errors[0]).toMatch(/daily limit can't be above/);
    expect(paid.cleanSettings('dataforseo', { grades: ['B'] }).errors[0]).toMatch(/grade A/);
    expect(paid.cleanSettings('millionverifier', { dailyLimit: '12.7', maxPerLead: 9 }).errors[0]).toMatch(/1 to 6/);
    expect(paid.cleanSettings('millionverifier', { dailyLimit: '12.7' }).value.dailyLimit).toBe(12);
    expect(paid.cleanSettings('nope', {}).errors[0]).toMatch(/unknown provider/);
  });

  it('stops at the daily limit, counts refusals, and honours "off"', async () => {
    paid._resetPaid({ settings: { millionverifier: { dailyLimit: 2, monthlyLimit: 100 }, claude: { enabled: false } } });
    const holder = { target: {} };
    await paid.withRunSpend(holder, async () => {
      for (let i = 0; i < 2; i++) { expect((await paid.allowSpend('millionverifier', 1)).ok).toBe(true); paid.recordSpend('millionverifier', { calls: 1 }); }
      expect(await paid.allowSpend('millionverifier', 1)).toMatchObject({ ok: false, reason: expect.stringMatching(/daily limit reached \(2 checks\)/) });
      expect(await paid.allowSpend('claude')).toMatchObject({ ok: false, reason: expect.stringMatching(/turned off/) });
    });
    expect(holder.target.millionverifier).toMatchObject({ calls: 2, skipped: 1 });
    expect(holder.target.claude).toMatchObject({ calls: 0, skipped: 1 });
  });

  it('keeps bought answers and spend in the DB, so a restart (or deploy) buys nothing again', async () => {
    vi.stubEnv('LEADFINDER_DB_URL', 'https://db.example.test'); vi.stubEnv('LEADFINDER_DB_SECRET_KEY', 'sk_test');
    const db = fakeDb();
    paid._resetPaid({ fetchImpl: db.fetchImpl });
    await paid.paidCacheSet('dataforseo', 'acme.com', { ok: true, organicTraffic: 5 }, 0.025);
    paid.recordSpend('dataforseo', { calls: 2, costUsd: 0.025 });
    await new Promise((r) => setTimeout(r, 0));
    paid._resetPaid({ fetchImpl: db.fetchImpl }); // "restart": memory is gone, the DB is not
    expect(await paid.paidCacheGet('dataforseo', 'acme.com', 30)).toEqual({ ok: true, organicTraffic: 5 });
    const rep = await paid.paidUsageReport();
    expect(rep.providers.dataforseo.today).toMatchObject({ calls: 2, costUsd: 0.025 });
    // Settings saved on the page are read back.
    await paid.savePaidSettings('dataforseo', { dailyLimit: 1, grades: ['A'] }, 'admin@example.test');
    expect((await paid.getPaidSettings({ fresh: true })).dataforseo).toMatchObject({ dailyLimit: 1, grades: ['A'], updatedBy: 'admin@example.test' });
  });
});

describe('good lead gate', () => {
  const good = { domain: 'acme.com', type: 'private_lender', signals: { site: { reachable: true } }, score: { caps: ['no decision maker'] } };
  it('ignores people/contact caps but stops on permanent ones', () => {
    expect(leadQuality(good)).toEqual({ good: true, reason: null });
    expect(permanentCaps({ score: { caps: ['no contact', 'big lender (size claims on its site)'] } })).toEqual(['big lender (size claims on its site)']);
    expect(leadQuality({ ...good, blocked: 'bank' }).good).toBe(false);
    expect(leadQuality({ ...good, type: 'not_lender' }).reason).toMatch(/type not_lender/);
    expect(leadQuality({ ...good, score: { caps: ['already markets heavily: 30 live Google ads'] } }).reason).toMatch(/already C/);
  });
  it('buys DataForSEO only for the allowed grades and points', () => {
    expect(dataForSeoGate(good, { grade: 'B', points: 40, caps: [] }, { grades: ['A', 'B'] }).ok).toBe(true);
    expect(dataForSeoGate(good, { grade: 'B', points: 40, caps: [] }, { grades: ['A'] }).reason).toMatch(/grade B/);
    expect(dataForSeoGate(good, { grade: 'A', points: 40, caps: [] }, { grades: ['A'], minPoints: 50 }).reason).toMatch(/minimum 50/);
    expect(dataForSeoGate(good, { grade: 'C', points: 10, caps: ['high traffic site'] }, {}).reason).toMatch(/already C/);
    expect(whyFitGate('B', { whyFitGrades: ['A'] })).toBe(false);
  });
});

const DFS = { ok: true, organicTraffic: 0, organicKeywords: 4, top10Keywords: 1, trafficValueUsd: 20, paidKeywords: 0, paidSpendUsd: 0, runningGoogleAds: false, topKeywords: [] };
describe('DataForSEO at rescore', () => {
  beforeEach(() => paid._resetPaid());
  const lead = () => ({ id: 'acme.com', company: 'Acme Capital', domain: 'acme.com', type: 'private_lender', signals: { site: { reachable: true } }, notes: [] });

  it('reuses a fresh answer already on the lead', async () => {
    const l = lead(); l.signals.dataforseo = { ...DFS, organicTraffic: 9, checkedAt: new Date().toISOString() };
    const lookup = vi.fn();
    await addPaidSignals(l, { lookup, settings: { grades: ['A', 'B'] } });
    expect(lookup).not.toHaveBeenCalled();
    expect(l.trace.at(-1).detail).toMatch(/not bought again/);
  });

  it('does not buy for a lead the gate refuses, buys for one it accepts', async () => {
    const bad = { ...lead(), blocked: 'not_lender' };
    const lookup = vi.fn(async () => ({ ...DFS, organicTraffic: 3, checkedAt: new Date().toISOString() }));
    await addPaidSignals(bad, { lookup, settings: { grades: ['A', 'B'] } });
    expect(lookup).not.toHaveBeenCalled();
    expect(bad.trace.at(-1).detail).toMatch(/not bought: blocked/);
    // An "every grade" setting accepts any good lead (the real default is A and B).
    const ok = lead();
    await addPaidSignals(ok, { lookup, settings: { grades: ['A', 'B', 'C'] } });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(ok.signals.dataforseo).toMatchObject({ ok: true, organicTraffic: 3 });
  });
});

describe('MillionVerifier', () => {
  beforeEach(() => paid._resetPaid());
  it('spends nothing on a domain already shown to be catch-all, and nothing when the lead is not good', async () => {
    vi.stubEnv('MILLIONVERIFIER_API_KEY', 'k');
    await paid.paidCacheSet('mv-domain', 'catchall.example', { status: 'catch_all', at: new Date().toISOString() });
    const r = await verifyCandidates('catchall.example', ['jo@catchall.example', 'j.doe@catchall.example']);
    expect(r).toMatchObject({ method: 'millionverifier', reused: 'catch-all domain', statuses: { 'jo@catchall.example': 'catch_all' } });
    const off = await verifyCandidates('other.example', ['a@other.example'], { noMv: true, smtp: async () => ({}) });
    expect(off.method).toBe('smtp');
    vi.unstubAllEnvs();
  });
});
