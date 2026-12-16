// Paid data only for lenders that can still become a good lead; every other lender is saved with the free research.
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canStillBeGood, worthCounts } from '../../src/paid/worth.js';
import { withRunSpend } from '../../src/paid/index.js';
import { addPaidSignals } from '../../src/lender/paidSignals.js';
import { findContacts } from '../../src/lender/contacts/index.js';
import { runLenderPipeline } from '../../src/lender/pipeline.js';
import { computeScore } from '../../src/lender/score.js';
import { runToRows } from '../../src/lender/leadDb.js';
import { newLender } from '../../src/lender/schema.js';
import { SCHEDULE_DEFAULTS, cleanSchedule, goodRule, isGoodLead } from '../../src/lender/schedule/rules.js';
import { scheduledEngine } from '../../src/jobs.js';
import { traceFor } from '../../src/lender/trace.js';

beforeAll(() => { process.env.LENDER_OFFLINE = '1'; process.env.LENDER_SMTP = 'off'; delete process.env.MILLIONVERIFIER_API_KEY; });
const rule = goodRule(SCHEDULE_DEFAULTS);
const dm = { name: 'Maria Lopez', firstName: 'Maria', lastName: 'Lopez', title: 'Founder', confirmed: true };
const lender = (over = {}) => newLender({
  id: 'acme.com', company: 'Acme Funding', domain: 'acme.com', website: 'https://acme.com', type: 'direct_lender', typeEvidence: { confidence: 0.9 },
  activity: { loans: 20 }, hq: { city: 'Tampa', state: 'FL' }, decisionMaker: dm, people: [dm], stages: { people: 'x' },
  signals: { site: { reachable: true, hasPhone: false, builder: true, platform: 'wix' }, googleAds: { running: false }, gbpChecked: true, traffic: { tier: 'low' } },
  contacts: { business: { emails: [], phones: [], whatsapp: [] }, owner: { email: null, phone: null } }, ...over,
});
const emails = (...v) => ({ business: { emails: v.map((value) => ({ value, status: 'unknown', source: 'website', generic: /^(info|loans)@/.test(value) })), phones: [], whatsapp: [] }, owner: { email: null, phone: null } });

describe('can this lender still be a good lead', () => {
  it('says yes while everything missing can still be found, and names the first thing that can not', () => {
    const ask = (over, step = 'owner_email', n = 1) => canStillBeGood(lender(over), rule, step, { businessEmails: n });
    expect(ask({})).toMatchObject({ ok: true, reason: null });
    expect(ask({ decisionMaker: null })).toMatchObject({ ok: false, reason: 'no owner found' });
    expect(ask({ decisionMaker: null, stages: {} }, 'people').ok).toBe(true); // the owner search has not run yet
    expect(ask({}, 'owner_email', 0)).toMatchObject({ ok: false, reason: 'no business email published' });
    expect(ask({ website: null })).toMatchObject({ ok: false, reason: 'no website' });
    expect(ask({}, 'business_email').reason).toBe('no owner email confirmed');
    expect(ask({ type: 'bank' }).reason).toMatch(/type bank/);
    expect(ask({ signals: { ...lender().signals, site: { reachable: false } } }).reason).toMatch(/does not load/);
    expect(ask({ signals: { ...lender().signals, googleAds: { running: true, liveAds30d: 30, adCount: 80 } } }).reason).toMatch(/markets heavily/);
  });

  it('a minimum fit from the schedule, 15 points (medium fit) unless changed; it does not change what a good lead is', () => {
    const top = canStillBeGood(lender(), rule, 'owner_email', { businessEmails: 1 }).points;
    expect(canStillBeGood(lender(), { ...rule, minPoints: top }, 'owner_email', { businessEmails: 1 }).ok).toBe(true);
    expect(canStillBeGood(lender(), { ...rule, minPoints: top + 1 }, 'owner_email', { businessEmails: 1 }).reason).toMatch(/fit too weak/);
    expect(cleanSchedule({}).value.minFitPoints).toBe(15);
    expect(cleanSchedule({ minFitPoints: 101 }).errors[0]).toMatch(/Fit points/);
    expect(goodRule({ grades: ['A'], required: [] }).minPoints).toBe(15); // schedules saved before the setting existed
    const row = { grade: 'B', points: 16, website: 'x', owner_name: 'x', owner_email: 'x', business_email: 'x' };
    expect(isGoodLead(row, SCHEDULE_DEFAULTS)).toBe(true);
    expect(scheduledEngine({ goodRule: rule }).goodRule).toEqual(rule);
  });
});

describe('email checks stop as soon as a lender can not be good', () => {
  const run = async (l, answer) => {
    const asked = [];
    await withRunSpend({ target: {}, enrichAll: true, goodRule: rule }, () => findContacts(l, {
      fetch: async (url) => ({ status: 404, url, body: '' }), mv: async (e) => { asked.push(e); return answer(e); }, skipSec: true, skipAapl: true, search: null,
    }));
    return asked;
  };
  const isOwner = (e) => /maria|lopez/.test(e);

  it('no owner: nothing is checked, the published address stays on the lead', async () => {
    const l = lender({ decisionMaker: null, contacts: emails('info@acme.com') });
    expect(await run(l, () => 'verified')).toEqual([]);
    expect(l.paidFor).toMatchObject({ ok: false, reason: 'no owner found' });
    expect(l.contacts.business.emails.map((e) => e.value)).toEqual(['info@acme.com']);
    expect(traceFor(l, 'business_email').some((e) => /not paid for/.test(e.detail))).toBe(true);
  });

  it('no business address published: the owner address is not checked either', async () => {
    const l = lender();
    expect(await run(l, () => 'verified')).toEqual([]);
    expect(l.paidFor.reason).toBe('no business email published');
  });

  it('owner address not confirmed: the business addresses are not checked', async () => {
    const l = lender({ contacts: emails('info@acme.com', 'loans@acme.com') });
    const asked = await run(l, () => 'catch_all');
    expect(asked).toHaveLength(1);
    expect(isOwner(asked[0])).toBe(true);
    expect(l.contacts.owner.email).toBe(null);
    expect(l.paidFor).toMatchObject({ ok: false, step: 'business_email', reason: 'no owner email confirmed' });
  });

  it('a lead that can count as good with its published owner address is always checked, also below the minimum fit', async () => {
    const l = lender({ contacts: emails('info@acme.com') });
    const asked = [];
    await withRunSpend({ target: {}, goodRule: { ...rule, minPoints: 100 } }, () => findContacts(l, {
      site: { home: { url: 'https://acme.com', html: '<a href="mailto:maria@acme.com">maria@acme.com</a> info@acme.com', text: 'maria@acme.com info@acme.com' }, all: [{ url: 'https://acme.com', html: '<a href="mailto:maria@acme.com">maria@acme.com</a> info@acme.com', text: 'maria@acme.com info@acme.com' }], team: [] },
      fetch: async (url) => ({ status: 404, url, body: '' }), mv: async (e) => { asked.push(e); return 'verified'; }, skipSec: true, skipAapl: true, skipSitemap: true, render: false, search: null,
    }));
    expect(asked).toEqual(['maria@acme.com', 'info@acme.com']);
    expect(l.paidFor.ok).toBe(true);
  });

  it('owner confirmed: business addresses until one exists, not all of them', async () => {
    const l = lender({ contacts: emails('info@acme.com', 'old@acme.com', 'loans@acme.com') });
    const asked = await run(l, (e) => (e === 'old@acme.com' ? 'invalid' : 'verified'));
    expect(isOwner(asked[0])).toBe(true);
    expect(asked.slice(1)).toEqual(['old@acme.com', 'info@acme.com']);
    expect(l.paidFor.ok).toBe(true);
  });
});

describe('DataForSEO is the last thing bought, only for good leads', () => {
  const buy = async (l) => { const asked = []; await withRunSpend({ target: {}, enrichAll: true, goodRule: rule }, () => addPaidSignals(l, { settings: { grades: ['A', 'B'] }, lookup: async (d) => { asked.push(d); return { ok: true, organicTraffic: 5, organicKeywords: 1, top10Keywords: 0, trafficValueUsd: 1, runningGoogleAds: false, topKeywords: [], checkedAt: new Date().toISOString() }; } })); return asked; };
  const done = (over) => lender({ stages: { people: 'x', contacts: 'x' }, ...over });
  const full = { business: { emails: [{ value: 'info@acme.com', status: 'verified' }], phones: [], whatsapp: [] }, owner: { email: { value: 'maria@acme.com', status: 'verified' }, phone: null } };
  it('bought with every must-have there, not with one missing, also when the others are researched too', async () => {
    expect(await buy(done({ contacts: full }))).toEqual(['acme.com']);
    const l = done({ contacts: { ...full, owner: { email: null, phone: null } } });
    expect(await buy(l)).toEqual([]);
    expect(traceFor(l, 'traffic').at(-1).detail).toMatch(/not bought: can't be a good lead \(no owner email confirmed\)/);
  });
});

describe('a whole round', () => {
  const round = async (list) => {
    const seen = { people: [], contacts: [], dfs: [], llm: {}, why: {} };
    const state = await runLenderPipeline({
      name: 't', runDir: fs.mkdtempSync(path.join(os.tmpdir(), 'worth-')), states: ['FL'], limit: 5, grok: { mode: 'off' }, enrichAll: true, goodRule: rule, concurrency: 1,
      paidSignals: async (l) => { if (canStillBeGood(l, rule, 'final').ok) seen.dfs.push(l.id); return l; },
      modules: {
        __noDynamic: true, discoverLenders: async () => list, qualifyLender: async (l) => l, collectSignals: async (l) => l,
        scoreLender: async (l, o) => { const r = computeScore(l); l.score = { grade: r.grade, points: r.points, caps: r.caps }; seen.why[l.id] = o.whyFit; return l; },
        findDecisionMaker: async (l, o) => { seen.people.push(l.id); seen.llm[l.id] = o.llm; if (!/noowner/.test(l.id)) l.decisionMaker = dm; return l; },
        findContacts: async (l) => {
          seen.contacts.push(l.id);
          l.contacts = { business: { emails: [{ value: `info@${l.id}`, status: 'verified' }], phones: [], whatsapp: [] }, owner: { email: l.decisionMaker ? { value: `maria@${l.id}`, status: 'verified' } : null, phone: null } };
          return l;
        },
      },
    });
    return { seen, state };
  };
  const L = (id, over = {}) => lender({ id, domain: id, website: `https://${id}`, company: `Company ${id}`, decisionMaker: null, people: [], stages: {}, ...over });
  const heavy = { signals: { ...lender().signals, googleAds: { running: true, liveAds30d: 30, adCount: 80 } } };

  it('free research for all, best fit first, paid data for the good one only, all of them saved', async () => {
    const { seen, state } = await round([L('heavy.com', heavy), L('noowner.com', { activity: { loans: 0 } }), L('good.com')]);
    expect(seen.people).toEqual(['good.com', 'noowner.com', 'heavy.com']);
    expect(seen.contacts.sort()).toEqual(['good.com', 'heavy.com', 'noowner.com']);
    expect(seen.dfs).toEqual(['good.com']);
    expect(seen.llm).toMatchObject({ 'heavy.com': false });
    expect(seen.llm['good.com']).not.toBe(false);
    expect(seen.why).toEqual({ 'good.com': true, 'heavy.com': false, 'noowner.com': false });
    const { rows } = runToRows(state, { workspaceUuid: 'w', jobId: 'j' });
    expect(rows.map((r) => r.id).sort()).toEqual(['good.com', 'heavy.com', 'noowner.com']);
    expect(rows.filter((r) => isGoodLead(r, SCHEDULE_DEFAULTS)).map((r) => r.id)).toEqual(['good.com']);
    expect(rows.find((r) => r.id === 'heavy.com')).toMatchObject({ blocked: null, owner_name: 'Maria Lopez', business_email: 'info@heavy.com' });
  });

  it('nobody can be good: nothing is bought, everybody is still saved, and the count says why', async () => {
    const { seen, state } = await round([L('heavy.com', heavy), L('noowner.com')]);
    expect(seen.dfs).toEqual([]);
    expect(worthCounts(state.lenders)).toEqual({ yes: 0, no: 2, why: { 'already markets heavily': 1, 'no owner found': 1 } });
    expect(runToRows(state, {}).rows).toHaveLength(2);
  });
});
