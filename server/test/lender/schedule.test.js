import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { createFakePostgrest } from '../helpers/fakePostgrest.js';
import { connect, disconnect, jobsRepo, col } from '../../src/db.js';
import { clearKvMemory, kvGet } from '../../src/kv.js';
import { scheduledEngine } from '../../src/jobs.js';
import { allowSpend, recordSpend, withRunSpend, runEnrichesAll, _resetPaid } from '../../src/paid/index.js';
import { leadQualityFor, dataForSeoGate } from '../../src/paid/gate.js';
import { runLenderPipeline } from '../../src/lender/pipeline.js';
import {
  cleanSchedule, dueToday, nextStart, isGoodLead, nextSource, advanceCursor, roundLimit, stopReason, dayTotals, engineSwitches, leadGrade, withLeadGrade, NOT_GOOD,
  SCHEDULE_DEFAULTS, ALL_STATES, STATES_PER_ROUND,
} from '../../src/lender/schedule/rules.js';
import { CITIES } from '../../src/lender/schedule/cities.js';
import { saveSchedule, getSchedule, getDays, tickWorkspace, runNow, stopNow, scheduleView } from '../../src/lender/schedule/index.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const S = (o = {}) => ({ ...SCHEDULE_DEFAULTS, enabled: true, armedAt: '2026-12-10T00:00:00Z', ...o });
const good = (o = {}) => ({ grade: 'A', website: 'https://x.com', owner_name: 'Ann Lee', owner_email: 'ann@x.com', business_email: 'info@x.com', business_email_status: 'verified', data: {}, ...o });

describe('schedule rules', () => {
  it('validates settings and keeps must-haves collected', () => {
    expect(cleanSchedule({}).errors).toEqual([]);
    expect(cleanSchedule({ target: 0 }).errors[0]).toMatch(/leads per day/);
    expect(cleanSchedule({})).toMatchObject({ value: { target: 40, targetMax: 50, saveMode: 'all', enrichOthers: true } });
    expect(cleanSchedule({ target: 60, targetMax: 50 }).errors[0]).toMatch(/can not be lower/);
    expect(cleanSchedule({ target: 60 })).toMatchObject({ errors: [], value: { target: 60, targetMax: 60 } });
    expect(cleanSchedule({ saveMode: 'good', enrichOthers: false }).value).toMatchObject({ saveMode: 'good', enrichOthers: false });
    expect(cleanSchedule({ time: '25:00' }).errors[0]).toMatch(/Start time/);
    expect(cleanSchedule({ timezone: 'Mars/Base' }).errors[0]).toMatch(/time zone/);
    expect(cleanSchedule({ allStates: false, states: 'fl, zz' }).errors[0]).toMatch(/"ZZ"/);
    expect(cleanSchedule({ allStates: false, states: [] }).errors[0]).toMatch(/at least one state/);
    expect(cleanSchedule({ maxSpendUsd: '' }).errors[0]).toMatch(/Paid API spend/);
    const v = cleanSchedule({ allStates: false, states: 'fl, tx, FL', collect: [], required: ['owner_email'] }).value;
    expect(v.states).toEqual(['FL', 'TX']);
    expect(v.collect).toContain('owner_email');
    expect(v.collect).not.toContain('traffic');
  });

  it('is due after the start time in its own time zone, on picked days only', () => {
    const at = (iso) => dueToday(S(), new Date(iso)); // 06:00 New York = 11:00 UTC in December
    expect(at('2026-12-16T10:59:00Z')).toBeNull();
    expect(at('2026-12-16T11:00:00Z')).toBe('2026-12-16');
    expect(at('2026-12-17T03:00:00Z')).toBe('2026-12-16'); // still Dec 16 in New York: a late server catches up
    expect(dueToday(S({ days: ['mon'] }), new Date('2026-12-16T15:00:00Z'))).toBeNull(); // a Wednesday
    expect(dueToday(S({ enabled: false }), new Date('2026-12-16T15:00:00Z'))).toBeNull();
    // Summer time: 06:00 New York = 10:00 UTC.
    expect(dueToday(S({ armedAt: null }), new Date('2026-07-01T10:00:00Z'))).toBe('2026-07-01');
  });

  it('turned on after the start time, it waits for the next day', () => {
    const s = S({ armedAt: '2026-12-16T15:00:00Z' });
    expect(dueToday(s, new Date('2026-12-16T16:00:00Z'))).toBeNull();
    expect(nextStart(s, new Date('2026-12-16T16:00:00Z'))).toMatchObject({ day: '2026-12-17', weekday: 'thu', inDays: 1 });
    expect(dueToday(s, new Date('2026-12-17T11:00:00Z'))).toBe('2026-12-17');
    expect(nextStart(S({ days: ['mon'] }), new Date('2026-12-16T16:00:00Z'))).toMatchObject({ day: '2026-12-21', weekday: 'mon' });
    expect(nextStart(S({ enabled: false }))).toBeNull();
  });

  it('counts a lead as good only with the grade and every must-have', () => {
    const s = S();
    expect(isGoodLead(good(), s)).toBe(true);
    expect(isGoodLead(good({ grade: 'C' }), s)).toBe(false);
    expect(isGoodLead(good({ owner_email: null }), s)).toBe(false);
    expect(isGoodLead(good({ business_email_status: 'invalid' }), s)).toBe(false);
    expect(isGoodLead(good({ blocked: 'bank' }), s)).toBe(false);
    expect(isGoodLead(good({ owner_email: null, grade: 'C' }), S({ grades: ['A', 'B', 'C'], required: [] }))).toBe(true);
  });

  it('puts every kept lead in one of two sections: A good, B other', () => {
    const s = S();
    const rows = [good({ id: 1 }), good({ id: 2, grade: 'C' }), good({ id: 3, owner_email: null, csv: { Grade: 'A', Company: 'X' } }), good({ id: 4, blocked: 'bank' })];
    expect(rows.map((r) => leadGrade(r, s))).toEqual(['A', 'B', 'B', null]);
    const out = withLeadGrade(rows, s);
    expect(out[1]).toMatchObject({ grade: 'B', fit: 'C' });
    expect(out[2].csv).toEqual({ Grade: 'B', Company: 'X' });
    expect(rows[2].csv.Grade).toBe('A'); // the stored row is not changed
    // Another must-have changes the sections at once. List rows have no `data`: loan types then come from the csv row.
    expect(leadGrade(good({ owner_email: null }), S({ required: ['website'] }))).toBe('A');
    expect(leadGrade(good({ data: undefined, csv: { Products: 'DSCR' } }), S({ required: ['loan_types'] }))).toBe('A');
    expect(leadGrade(good({ data: undefined, csv: {} }), S({ required: ['loan_types'] }))).toBe('B');
  });

  it('goes through every state, then Google Maps city by city, then says nothing is left', () => {
    const s = S(); let cursor = {}; const now = new Date('2026-12-16T12:00:00Z'); const seen = new Set(); let rounds = 0;
    for (;;) {
      const n = nextSource(s, cursor, now);
      if (n.source !== 'directories') break;
      expect(n.states.length).toBeLessThanOrEqual(STATES_PER_ROUND);
      n.states.forEach((x) => seen.add(x));
      cursor = advanceCursor(cursor, { ...n, limit: 40 }, { found: 3, complete: true }, new Date(now.getTime() + ++rounds * 1000));
    }
    expect(seen.size).toBe(ALL_STATES.length);
    const cities = new Set();
    for (;;) {
      const n = nextSource(s, cursor, now);
      if (!n) break;
      expect(n.source).toBe('maps');
      n.cities.forEach((c) => { expect(cities.has(c)).toBe(false); cities.add(c); });
      cursor = advanceCursor(cursor, { ...n, limit: 40 }, { found: 50, complete: true }, new Date(now.getTime() + ++rounds * 1000));
    }
    expect(cities.size).toBe(Object.values(CITIES).flat().length);
    expect(nextSource(s, cursor, now)).toBeNull();
    expect(nextSource(s, cursor, new Date(now.getTime() + 15 * 86400000)).source).toBe('directories'); // read again after 14 days
  });

  it('a full round, or one that was cut short, does not mark its states as used up', () => {
    const r = { source: 'directories', states: ['FL'], limit: 40 };
    expect(advanceCursor({}, r, { found: 40, complete: true }).FL.dirEmptyAt).toBeUndefined();
    expect(advanceCursor({}, r, { found: 2, complete: false }).FL.dirEmptyAt).toBeUndefined();
    expect(advanceCursor({}, r, { found: 39, complete: true }).FL.dirEmptyAt).toBeTruthy();
  });

  it('sizes rounds from the share of good leads', () => {
    expect(roundLimit({ target: 100, good: 0, saved: 0 })).toBe(40);
    expect(roundLimit({ target: 100, good: 98, saved: 300 })).toBe(10);
    expect(roundLimit({ target: 100, good: 92, saved: 300 })).toBeGreaterThan(20);
  });

  it('stops for target, time, money, checks, page limits, bad rounds and failures', () => {
    const now = new Date('2026-12-16T12:00:00Z');
    const day = (rounds, o = {}) => ({ target: 100, startedAt: '2026-12-16T11:00:00Z', rounds, ...o });
    const r = (o) => ({ n: 1, status: 'completed', good: 5, saved: 20, ...o });
    const s = S({ maxSpendUsd: 2, maxEmailChecks: 100, maxHours: 6 });
    expect(stopReason(day([]), s, { now })).toBeNull();
    expect(stopReason(day([r()]), s, { now })).toBeNull();
    expect(stopReason(day([r({ good: 100 })]), s, { now })).toEqual({ status: 'done', reason: null });
    expect(stopReason(day([r()], { startedAt: '2026-12-16T05:55:00Z' }), s, { now }).reason).toMatch(/6 hours/);
    expect(stopReason(day([r({ usd: 1.99 })]), s, { now }).reason).toMatch(/US\$2.00/);
    expect(stopReason(day([r({ checks: 99 })]), s, { now }).reason).toMatch(/100 email checks/);
    expect(stopReason(day([r()]), s, { now, limits: ['X monthly limit'] }).reason).toBe('X monthly limit');
    expect(stopReason(day([r({ good: 0 }), r({ n: 2, good: 0 })]), s, { now }).reason).toMatch(/no good lead/);
    expect(stopReason(day([r({ status: 'failed' }), r({ n: 2, status: 'failed', error: 'boom' })]), s, { now })).toMatchObject({ status: 'failed', reason: expect.stringMatching(/boom/) });
    expect(stopReason(day([r({ missing: ['x'] })]), s, { now }).status).toBe('failed');
  });

  it('does not count the spend of a resumed try twice', () => {
    expect(dayTotals([{ n: 1, usd: 0.5, checks: 10 }, { n: 1, usd: 0.8, checks: 15, resumed: true, saved: 20, good: 6 }, { n: 2, usd: 0.1 }])).toMatchObject({ usd: 0.9, checks: 15, saved: 20, good: 6 });
    expect(dayTotals([{ n: 1, usd: 0.5 }, { n: 1, usd: 0.8, resumed: false }]).usd).toBe(1.3);
  });

  it('switches off in the engine what is not collected', () => {
    const e = engineSwitches(S({ collect: ['website', 'owner_name'] }));
    expect(e).toEqual({ skipSignals: ['ads', 'gbp', 'traffic', 'organic'], dataForSeo: false, emailChecks: false, people: true, enrichAll: true });
    expect(engineSwitches(S({ enrichOthers: false })).enrichAll).toBe(false);
    expect(engineSwitches(S({ saveMode: 'good' })).enrichAll).toBe(false);
    expect(scheduledEngine({ engine: e }).enrichAll).toBe(true);
    const p = scheduledEngine({ source: 'maps', cities: ['Tampa, FL'], engine: e, cap: { usd: 1, checks: 5 } });
    expect(p.stageOpts.discover).toEqual({ fillNoWebsite: false, sources: ['maps'], mapsCities: ['Tampa, FL'] });
    expect(p.stageOpts.contacts.verifyBusiness).toBe(false);
    expect(typeof p.paidSignals).toBe('function');
    expect(p.spendCap).toEqual({ usd: 1, checks: 5 });
    expect(scheduledEngine(undefined)).toEqual({});
  });
});

describe('the cap of one run', () => {
  it('refuses paid calls over the run cap, per unit', async () => {
    _resetPaid({ settings: { dataforseo: { dailyLimit: 100, monthlyLimit: 100 } } });
    await withRunSpend({ target: {}, cap: { usd: 0.05, checks: 1 } }, async () => {
      expect((await allowSpend('dataforseo')).ok).toBe(true);
      recordSpend('dataforseo', { costUsd: 0.04 });
      expect(await allowSpend('dataforseo')).toMatchObject({ ok: false, reason: expect.stringMatching(/schedule/) });
      expect((await allowSpend('millionverifier')).ok).toBe(true);
      recordSpend('millionverifier', { calls: 1 });
      expect((await allowSpend('millionverifier')).ok).toBe(false);
    });
    expect((await allowSpend('dataforseo')).ok).toBe(true); // other runs are not capped
    _resetPaid();
  });
});

describe('research of the other leads', () => {
  const run = async (enrichAll) => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-'));
    const L = (id, caps) => ({ id, company: `Company ${id}`, domain: id, website: `https://${id}`, type: 'direct_lender', score: { grade: caps.length ? 'C' : 'A', caps } });
    const seen = { people: [], contacts: [], mv: [], dfs: [] };
    await runLenderPipeline({
      name: 't', runDir, states: ['FL'], limit: 5, grok: { mode: 'off' }, enrichAll,
      paidSignals: async (l) => { if (dataForSeoGate(l, l.score, { grades: ['A', 'B'] }, { all: runEnrichesAll() }).ok) seen.dfs.push(l.id); return l; },
      modules: {
        __noDynamic: true, discoverLenders: async () => [L('strong.com', []), L('heavy.com', ['already markets heavily: 30 live Google ads']), L('dead.com', ['website does not load']), L('namesake.com', ['website may belong to a namesake company (check by hand)'])],
        qualifyLender: async (l) => l, collectSignals: async (l) => l, scoreLender: async (l) => l,
        findDecisionMaker: async (l) => { seen.people.push(l.id); return l; },
        findContacts: async (l) => { seen.contacts.push(l.id); if (leadQualityFor(l, { all: runEnrichesAll() }).good) seen.mv.push(l.id); return l; },
      },
    });
    fs.rmSync(runDir, { recursive: true, force: true });
    return Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, v.sort().join()]));
  };
  it('full research: weak leads too, but never a dead site or a namesake company', async () => {
    expect(await run(true)).toEqual({ people: 'heavy.com,strong.com', contacts: 'heavy.com,strong.com', mv: 'heavy.com,strong.com', dfs: 'heavy.com,strong.com' });
  });
  it('switched off: only the leads that fit', async () => {
    expect(await run(false)).toEqual({ people: 'strong.com', contacts: 'strong.com', mv: 'strong.com', dfs: 'strong.com' });
  });
});

describe('the same lender twice in one run', () => {
  it('keeps the first one only', async () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-'));
    const L = (id, company, phone) => ({ id, company, domain: id, website: `https://${id}`, contacts: { business: { phones: [{ e164: phone }], emails: [], whatsapp: [] }, owner: {} } });
    const st = await runLenderPipeline({
      name: 't', runDir, states: ['FL'], limit: 5, grok: { mode: 'off' }, paidSignals: async (l) => l,
      modules: { __noDynamic: true, discoverLenders: async () => [L('noble.com', 'Noble Mortgage Investments LLC', '+13055550101'), L('noble-tx.com', 'Noble Mortgage Investments', '+13055550102'), L('other.com', 'Other Lending Group', '+13055550101'), L('fresh.com', 'Fresh Bridge Capital', '+13055550199')], qualifyLender: async (l) => l, collectSignals: async (l) => l, scoreLender: async (l) => l },
    });
    expect(st.lenders.map((l) => l.id)).toEqual(['noble.com', 'fresh.com']);
    expect(st.knownDropped).toHaveLength(2);
    fs.rmSync(runDir, { recursive: true, force: true });
  });
});

describe('the daily loop', () => {
  const WS = '3b9baa6e-0000-0000-0000-000000000001';
  let t0; let created; let rowsByJob; const limits = async () => [];
  const jobs = {
    async createLenderJob({ workspaceUuid, input, id }) {
      await jobsRepo.insert({ id, workspaceUuid, type: 'lender', status: 'running', options: input, target: input.limit, createdAt: new Date().toISOString() });
      created.push({ id, input });
    },
    async cancelJob(id) { await jobsRepo.update(id, { status: 'cancelled' }); },
  };
  const deps = (min = 0, o = {}) => ({ now: new Date(t0 + min * 60000), jobs, limits, rows: async (_w, id) => rowsByJob[id] || [], ...o });
  const finishJob = async (id, { nGood = 0, nOther = 0, status = 'completed', stats = {} } = {}) => {
    rowsByJob[id] = [...Array(nGood)].map((_, i) => good({ id: `${id}g${i}` })).concat([...Array(nOther)].map((_, i) => good({ id: `${id}o${i}`, grade: 'C' })));
    await jobsRepo.update(id, { status, stats: { lenders: nGood + nOther, found: 40, discoverDone: true, elapsedMs: 60000, spend: { dataforseo: { costUsd: 0.1, calls: 4 }, millionverifier: { calls: 12 } }, ...stats } });
  };

  beforeAll(async () => { await connect({ url: 'https://x.sched.example.test', key: 'k', fetchImpl: createFakePostgrest('sched.example.test').fetchImpl }); });
  afterAll(() => disconnect());
  beforeEach(async () => {
    clearKvMemory(); created = []; rowsByJob = {}; await col('jobs').deleteMany({ workspaceUuid: WS });
    t0 = Date.parse('2026-12-16T11:00:00Z');
    await saveSchedule(WS, { enabled: true, target: 30, targetMax: 30, saveMode: 'all' }, 'o@x.com', new Date('2026-12-15T20:00:00Z'));
  });

  it('runs rounds until the target is reached, once a day', async () => {
    expect(await tickWorkspace(WS, deps(-1))).toBe('idle');
    expect(await tickWorkspace(WS, deps(0))).toBe('round 1 started');
    expect(created[0].id).toBe('sched-3b9baa6e-2026-12-16-r1-t1');
    expect(created[0].input.states).toHaveLength(8);
    expect(await tickWorkspace(WS, deps(1))).toBe('working');
    expect(created).toHaveLength(1);
    await finishJob(created[0].id, { nGood: 12, nOther: 28 });
    expect(await tickWorkspace(WS, deps(60))).toBe('round 2 started');
    expect(created[1].input.states).not.toEqual(created[0].input.states); // the next states
    expect(created[1].input.scheduled.cap.usd).toBeCloseTo(SCHEDULE_DEFAULTS.maxSpendUsd - 0.1);
    await finishJob(created[1].id, { nGood: 18, nOther: 10 });
    expect(await tickWorkspace(WS, deps(120))).toBe('day done');
    const [d] = await getDays(WS);
    expect(d).toMatchObject({ status: 'done', totals: { good: 30, saved: 68, checks: 24, usd: 0.2 } });
    expect(await tickWorkspace(WS, deps(121))).toBe('idle');
    expect(await tickWorkspace(WS, deps(24 * 60))).toBe('round 1 started'); // the next day
    expect((await getDays(WS)).map((x) => x.day)).toEqual(['2026-12-17', '2026-12-16']);
  });

  it('a range: goes on below the minimum, stops inside it, and keeps counting the others', async () => {
    await saveSchedule(WS, { target: 20, targetMax: 25 }, null, new Date('2026-12-15T20:00:00Z'));
    await tickWorkspace(WS, deps(0));
    await finishJob(created[0].id, { nGood: 19, nOther: 21 });
    expect(await tickWorkspace(WS, deps(60))).toBe('round 2 started'); // 19 is not enough
    expect(created[1].input.limit).toBe(16); // aims for 25: 6 more at (19+12)/(40+40)
    await finishJob(created[1].id, { nGood: 3, nOther: 12 });
    expect(await tickWorkspace(WS, deps(90))).toBe('day done');
    expect((await getDays(WS))[0]).toMatchObject({ status: 'done', target: 20, targetMax: 25, totals: { good: 22, saved: 55 } });
  });

  it('good leads only: the others are left out, but still count for sizing the next round', async () => {
    await saveSchedule(WS, { saveMode: 'good' }, null, new Date('2026-12-15T20:00:00Z'));
    await tickWorkspace(WS, deps(0));
    expect(created[0].input.scheduled.goodOnly).toEqual({ grades: ['A', 'B'], required: SCHEDULE_DEFAULTS.required });
    expect(created[0].input.scheduled.engine.enrichAll).toBe(false);
    await finishJob(created[0].id, { nGood: 4, nOther: 36 });
    rowsByJob[created[0].id] = rowsByJob[created[0].id].map((r) => (r.grade === 'C' ? { ...r, blocked: NOT_GOOD } : r));
    expect(await tickWorkspace(WS, deps(60))).toBe('round 2 started');
    expect((await getDays(WS))[0].totals).toMatchObject({ good: 4, saved: 4, hidden: 36 });
    expect(created[1].input.limit).toBe(40);
  });

  it('two ticks at the same moment start one round only', async () => {
    await Promise.all([tickWorkspace(WS, deps(0)), tickWorkspace(WS, deps(0))]);
    expect(created).toHaveLength(1);
  });

  it('a second server can not start the same round again', async () => {
    await tickWorkspace(WS, deps(0));
    const plan = await kvGet(`lender-days:${WS}`);
    await finishJob(created[0].id, { nGood: 1, nOther: 5 });
    await tickWorkspace(WS, deps(60));
    const { kvSet } = await import('../../src/kv.js'); await kvSet(`lender-days:${WS}`, plan); // what the other server still sees
    await tickWorkspace(WS, deps(60));
    expect(created.map((c) => c.id)).toEqual(['sched-3b9baa6e-2026-12-16-r1-t1', 'sched-3b9baa6e-2026-12-16-r2-t1']);
  });

  it('repeats a round that a restart interrupted, at most 3 times, in the same folder', async () => {
    await tickWorkspace(WS, deps(0));
    for (let n = 1; n <= 2; n++) {
      await finishJob(created.at(-1).id, { status: 'interrupted' });
      expect(await tickWorkspace(WS, deps(n))).toBe('round retried');
    }
    expect(new Set(created.map((c) => c.input.name)).size).toBe(1);
    expect(new Set(created.map((c) => c.input.states.join())).size).toBe(1);
    await finishJob(created.at(-1).id, { status: 'interrupted' });
    expect(await tickWorkspace(WS, deps(5))).toBe('round 2 started');
  });

  it('repairs a round whose job was never created', async () => {
    const broken = { ...jobs, createLenderJob: async () => { throw new Error('crash'); } };
    await expect(tickWorkspace(WS, deps(0, { jobs: broken }))).rejects.toThrow('crash');
    expect(await tickWorkspace(WS, deps(1))).toBe('round repaired');
    expect(created).toHaveLength(1);
    expect((await getDays(WS))[0].rounds).toHaveLength(1);
  });

  it('stops when a paid limit is reached, and does not start again that day', async () => {
    expect(await tickWorkspace(WS, deps(0, { limits: async () => ['The MillionVerifier monthly limit on the Paid APIs page was reached.'] }))).toBe('day stopped');
    expect(created).toHaveLength(0);
    expect(await tickWorkspace(WS, deps(5))).toBe('idle');
  });

  it('Run now and Stop; a stopped manual run does not replace the scheduled one', async () => {
    const d = await runNow(WS, 'o@x.com', deps(-120));
    expect(d).toMatchObject({ manual: true, status: 'running', by: 'o@x.com' });
    await expect(runNow(WS, 'o@x.com', deps(-119))).rejects.toMatchObject({ status: 409 });
    expect((await stopNow(WS, 'o@x.com', deps(-118))).status).toBe('stopped');
    await expect(stopNow(WS, 'o@x.com', deps(-117))).rejects.toMatchObject({ status: 409 });
    expect(await tickWorkspace(WS, deps(0))).toBe('round 1 started');
    expect((await getDays(WS)).map((x) => x.id).sort()).toEqual(['2026-12-16', '2026-12-16-2']);
  });

  it('turning it off ends the day after the current round', async () => {
    await tickWorkspace(WS, deps(0));
    await saveSchedule(WS, { enabled: false });
    expect(await tickWorkspace(WS, deps(1))).toBe('working');
    await finishJob(created[0].id, { nGood: 2, nOther: 2 });
    expect(await tickWorkspace(WS, deps(2))).toBe('day stopped');
    expect((await scheduleView(WS, new Date(t0))).next).toBeNull();
  });

  it('saving other settings keeps the start; a wrong setting is refused', async () => {
    const before = (await getSchedule(WS)).armedAt;
    await saveSchedule(WS, { target: 50 }, null, new Date(t0 + 3600000));
    expect((await getSchedule(WS)).armedAt).toBe(before);
    await saveSchedule(WS, { time: '07:00' }, null, new Date(t0 + 3600000));
    expect((await getSchedule(WS)).armedAt).not.toBe(before);
    await expect(saveSchedule(WS, { target: -1 })).rejects.toMatchObject({ status: 400 });
  });
});
