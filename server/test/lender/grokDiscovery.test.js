import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import crypto from 'node:crypto';
import request from 'supertest';
import { createFakePostgrest } from '../helpers/fakePostgrest.js';
import { config } from '../../src/config.js';
import { connect, disconnect } from '../../src/db.js';
import { createApp, seedAdmin } from '../../src/app.js';
import { GLOBAL_RULES, grokPrompt } from '../../src/lender/grok.js';
import {
  buildGrokDiscoveryJob, discoveryInput, validateDiscoveryItem, dedupeCandidates, matchKnown, candidateToLender,
  startGrokDiscovery, receiveGrokDiscoveryReport, importGrokDiscoveryReport, pendingCandidates, markCandidatesPicked,
  candidateRows, findDiscoveryRun, DISCOVERY_ITEM_TEMPLATE, MAX_KNOWN_DOMAINS, THIN_STATES,
} from '../../src/lender/grokDiscovery.js';
import { mergeGrokActivity, carryGrokActivity, ACTIVITY_STAGE } from '../../src/lender/grokActivity.js';
import { leadDb } from '../../src/lender/leadDb.js';
import { runLenderPipeline } from '../../src/lender/pipeline.js';
import { TOOLS } from '../../src/lender/trace.js';
import { tempRunsDir, stubModules } from './helpers.js';

const NOW = new Date('2026-12-11T12:00:00Z');
const daysAgo = (n, from = NOW) => new Date(from.getTime() - n * 86400000).toISOString().slice(0, 10);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

const item = (o = {}) => ({
  company: 'Boise Bridge Capital LLC', website: 'https://www.boisebridge.com/loans?utm=x', hqCity: 'Boise', hqState: 'ID',
  phone: '(208) 345-6789', phoneSourceUrl: 'https://www.boisebridge.com/contact', lendsIn: ['ID', 'mt', 'Utah', 'XX'], loanTypes: ['Fix and Flip', 'DSCR'],
  evidence: [
    { date: daysAgo(9), text: 'Old post', url: 'https://x.com/boisebridge/status/1' },
    { date: daysAgo(2), text: 'Just funded $450k fix & flip in Meridian', url: 'https://x.com/boisebridge/status/2' },
  ],
  xUrl: 'https://twitter.com/BoiseBridge?s=20', sourceUrl: 'https://x.com/boisebridge/status/2', known: false, notes: null,
  ...o,
});

describe('discovery job', () => {
  it('builds the bot job: same envelope and global rules, discovery rules, window, places, known domains, item template', () => {
    const known = ['https://www.known1.com/x', 'known1.com', ...Array.from({ length: 200 }, (_, i) => `k${i}.com`)];
    const job = buildGrokDiscoveryJob({ states: ['MS', 'WV'], cities: ['Boise, ID'], queries: ['DSCR lender Jackson'], sinceDays: 7, knownDomains: known, runId: '11111111-2222-3333-4444-555555555555', reportTo: 'https://lg.example/api/lender/grok-report', token: 'tok', now: NOW });
    expect(job).toMatchObject({ runId: '11111111-2222-3333-4444-555555555555', bot: 'Lender finder', kind: 'discovery', test: false, reportTo: 'https://lg.example/api/lender/grok-report', reportHeader: 'Authorization: Bearer tok' });
    for (const r of GLOBAL_RULES) expect(job.rules).toContain(r);
    expect(job.rules.join(' ')).toMatch(/Never contact the lenders/);
    expect(job.rules.join(' ')).toMatch(/linkedin\.com/);
    expect(job.task).toContain('last 7 days (since 2026-12-04)');
    expect(job.task).toContain('"just funded"');
    expect(job.task).toContain('now lending in <state>');
    expect(job.task).toContain('MS, WV');
    expect(job.task).toContain('Boise, ID');
    expect(job.task).toContain('"DSCR lender Jackson"');
    expect(job.task).toContain(JSON.stringify(DISCOVERY_ITEM_TEMPLATE));
    expect(job.settings.knownDomains[0]).toBe('known1.com');
    expect(job.settings.knownDomains).toHaveLength(MAX_KNOWN_DOMAINS);
    expect(new Set(job.settings.knownDomains).size).toBe(MAX_KNOWN_DOMAINS);
    expect(job.settings.since).toBe('2026-12-04');
    const prompt = grokPrompt(job);
    expect(prompt).toContain(job.runId);
    expect(prompt).not.toContain('tok');
    expect(() => buildGrokDiscoveryJob({})).toThrow(/no states/);
  });

  it('validates the request', () => {
    expect(discoveryInput({ states: 'ms, wv, Delaware' }).value).toMatchObject({ states: ['MS', 'WV', 'DE'], cities: [], sinceDays: 7, mode: 'auto' });
    expect(discoveryInput({ states: ['ID'], cities: 'Boise, ID; Missoula, MT', sinceDays: 500, mode: 'manual' }).value).toMatchObject({ cities: ['Boise, ID', 'Missoula, MT'], sinceDays: 90, mode: 'manual' });
    expect(discoveryInput({ states: 'ZZ' }).error).toMatch(/Unknown state/);
    expect(discoveryInput({}).error).toMatch(/at least one/);
    expect(discoveryInput({ cities: 'Boise<script>' }).error).toMatch(/Cities/);
    expect(discoveryInput({ states: 'FL', mode: 'evil' }).value.mode).toBe('auto');
    expect(THIN_STATES).toEqual(expect.arrayContaining(['MS', 'WV', 'DE']));
  });
});

describe('validating bot items', () => {
  const v = (o, opts = {}) => validateDiscoveryItem(item(o), { sinceDays: 7, runId: 'r1', now: NOW, runStates: ['ID'], ...opts });

  it('turns a good item into a candidate: own site, HQ, published phone, X profile, in-window evidence only', () => {
    const { candidate: c } = v();
    expect(c).toMatchObject({
      key: 'boisebridge.com', company: 'Boise Bridge Capital LLC', domain: 'boisebridge.com', website: 'https://boisebridge.com/', hqCity: 'Boise', hqState: 'ID',
      lendsIn: ['ID', 'MT', 'UT'], loanTypes: ['fix and flip', 'dscr'], xUrl: 'https://x.com/BoiseBridge', sourceUrl: 'https://x.com/boisebridge/status/2', runStates: ['ID'],
    });
    expect(c.phone).toMatchObject({ e164: '+12083456789', url: 'https://www.boisebridge.com/contact' });
    expect(c.evidence).toEqual([{ date: daysAgo(2), text: 'Just funded $450k fix & flip in Meridian', url: 'https://x.com/boisebridge/status/2' }]);
    expect(c.dropped.join(' ')).toMatch(/older than 7 days/);
    // trail: every event is the Grok bot with a source
    expect(c.trace.length).toBeGreaterThan(3);
    for (const e of c.trace) expect(e.tool).toBe(TOOLS.grok);
    expect(c.trace.find((e) => e.field === 'website')).toMatchObject({ stage: 'discover', result: 'found', detail: 'https://boisebridge.com/' });
    expect(c.trace.find((e) => e.field === 'business_phone')).toMatchObject({ result: 'found', url: 'https://www.boisebridge.com/contact' });
    expect(c.trace.find((e) => e.field === 'activity')).toMatchObject({ stage: 'discover', result: 'rejected', detail: expect.stringMatching(/older than 7 days/) });
  });

  it('rejects junk and malicious items', () => {
    const bad = (x) => validateDiscoveryItem(x, { now: NOW }).rejected;
    expect(bad(null)).toBe('not an object');
    expect(bad(['x'])).toBe('not an object');
    expect(bad('Boise Bridge')).toBe('not an object');
    expect(v({ company: null }).rejected).toBe('no company name');
    expect(v({ company: { $ne: 1 } }).rejected).toBe('no company name');
    expect(v({ company: 'x'.repeat(200) }).rejected).toBe('no company name');
    expect(v({ company: '<img src=x onerror=alert(1)>' }).rejected).toMatch(/looks wrong/);
    expect(v({ company: 'https://evil.example' }).rejected).toMatch(/looks wrong/);
    expect(v({ sourceUrl: 'javascript:alert(1)', evidence: [] }).rejected).toBe('no source page');
    expect(v({ sourceUrl: 'https://www.linkedin.com/company/boise', evidence: [] }).rejected).toBe('no source page');
    expect(v({ company: 'Kiavi', website: 'https://kiavi.com' }).rejected).toMatch(/big \/ national lender/);
    expect(v({ company: 'First Boise Bank' }).rejected).toBe('bank');
    expect(v({ company: 'Idaho Central Credit Union' }).rejected).toBe('credit union');
    expect(v({ company: 'Ada County Title Company' }).rejected).toMatch(/non-lender/);
  });

  it('drops unusable fields instead of guessing', () => {
    const { candidate: c } = v({
      company: '  Boise\u0000 Bridge \u202eCapital  ', website: 'https://www.linkedin.com/company/boise-bridge', xUrl: 'https://x.com/search?q=lender',
      phone: '555', phoneSourceUrl: null, hqCity: 'Boise <b>', hqState: 'Idaho',
      evidence: [
        { date: daysAgo(1), text: 'no url' },
        { date: 'yesterday', text: 'bad date', url: 'https://x.com/a/status/9' },
        { date: daysAgo(-5), text: 'future', url: 'https://x.com/a/status/8' },
        { date: daysAgo(1), text: 'linkedin post', url: 'https://www.linkedin.com/posts/abc' },
        { date: daysAgo(1), text: 'x'.repeat(1000), url: 'https://news.example/deal' },
        { date: daysAgo(1), text: 'dup', url: 'https://news.example/deal' },
        'not an object',
      ],
      sourceUrl: 'https://boise.example/list', __proto__: { polluted: true },
    });
    expect(c.company).toBe('Boise Bridge Capital');
    expect(c.website).toBeNull();
    expect(c.domain).toBeNull();
    expect(c.key).toBe('boise-bridge-capital-id');
    expect(c.xUrl).toBeNull();
    expect(c.phone).toBeNull();
    expect(c.hqCity).toBeNull();
    expect(c.hqState).toBe('ID');
    expect(c.evidence).toHaveLength(1);
    expect(c.evidence[0].text).toHaveLength(280);
    expect(c.dropped.join(' | ')).toMatch(/not their own site.*not a valid US number|not a valid US number/s);
    expect(c.trace.some((e) => e.field === 'website' && e.result === 'rejected')).toBe(true);
    expect({}.polluted).toBeUndefined();
    // X profile given as the website becomes the X URL
    expect(v({ website: 'https://x.com/BoiseBridge', xUrl: null }).candidate).toMatchObject({ website: null, xUrl: 'https://x.com/BoiseBridge' });
    // phone printed but no page given
    expect(v({ phoneSourceUrl: '' }).candidate.phone).toBeNull();
  });

  it('merges items about the same lender inside one report', () => {
    const a = v().candidate;
    const b = v({ website: 'https://boisebridge.com', evidence: [{ date: daysAgo(1), text: 'Funded a DSCR loan in Boise', url: 'https://x.com/boisebridge/status/3' }] }).candidate;
    const c = v({ company: 'Other Lending', website: 'https://other.com', phone: null }).candidate;
    const out = dedupeCandidates([a, b, c]);
    expect(out).toHaveLength(2);
    expect(out[0].evidence.map((e) => e.url)).toEqual(['https://x.com/boisebridge/status/3', 'https://x.com/boisebridge/status/2']);
  });
});

describe('matching known lenders', () => {
  const rows = [
    { id: 'boisebridge.com', company: 'Boise Bridge Capital', domain: 'boisebridge.com', state: 'ID', phone: '+12083456789' },
    { id: 'peak.com', company: 'Peak Private Lending', domain: 'peak.com', state: 'UT', phone: '(801) 555-2368' },
    { id: 'capital-funding-tx', company: 'Capital Funding', domain: null, state: 'TX' },
    { id: 'capital-funding-fl', company: 'Capital Funding', domain: null, state: 'FL' },
    { id: 'solo-nostate', company: 'Granite Peak Lending', domain: null, state: null },
    { id: 'acme', company: 'Acme', domain: null, state: null },
  ];
  const cand = (o) => validateDiscoveryItem(item({ phone: null, ...o }), { now: NOW }).candidate;
  it('by domain, phone, then normalized name + state', () => {
    expect(matchKnown(cand({}), rows)).toMatchObject({ row: { id: 'boisebridge.com' }, by: 'domain' });
    expect(matchKnown(cand({ company: 'B B C', website: null, phone: '208.345.6789', phoneSourceUrl: 'https://p.example' }), rows)).toMatchObject({ row: { id: 'boisebridge.com' }, by: 'phone' });
    expect(matchKnown(cand({ company: 'The Capital Funding, LLC', website: null, hqState: 'FL' }), rows)).toMatchObject({ row: { id: 'capital-funding-fl' }, by: 'name + state' });
  });
  it('never matches on a name alone when it is ambiguous', () => {
    expect(matchKnown(cand({ company: 'Capital Funding', website: null, hqState: 'GA' }), rows)).toBeNull();
    expect(matchKnown(cand({ company: 'Capital Funding', website: null, hqState: null }), rows)).toBeNull(); // two known
    expect(matchKnown(cand({ company: 'Acme', website: null, hqState: null }), rows)).toBeNull(); // one word
    expect(matchKnown(cand({ company: 'Granite Peak Lending Inc', website: null, hqState: 'ID' }), rows)).toMatchObject({ row: { id: 'solo-nostate' }, by: 'name' });
    expect(matchKnown(cand({ company: 'Peak Private Lending', website: null, hqState: 'ID' }), rows)).toBeNull(); // other state
  });
});

describe('candidate -> lender record', () => {
  it('keeps the trail, adds dated activity (not loan counts), and applies the blocklist', () => {
    const c = validateDiscoveryItem(item(), { sinceDays: 7, runId: 'run-1', now: NOW }).candidate;
    const l = candidateToLender(c, NOW.toISOString());
    expect(l).toMatchObject({ id: 'boisebridge.com', company: 'Boise Bridge Capital LLC', website: 'https://boisebridge.com/', hq: { city: 'Boise', state: 'ID' }, lendsIn: ['ID', 'MT', 'UT'], blocked: null, activity: null });
    expect(l.discoveredFrom[0]).toMatchObject({ source: 'grok_discovery', url: 'https://x.com/boisebridge/status/2' });
    expect(l.contacts.business.phones[0]).toMatchObject({ e164: '+12083456789', source: 'grok_published' });
    expect(l.socials.x).toBe('https://x.com/BoiseBridge');
    expect(l.grokActivity).toEqual([expect.objectContaining({ date: daysAgo(2), runId: 'run-1' })]);
    expect(l.trace.filter((e) => e.stage === ACTIVITY_STAGE && e.result === 'found')).toHaveLength(1);
    expect(l.trace.filter((e) => e.field === 'activity' && e.result === 'rejected')).toHaveLength(1); // the old post, still explained
    expect(l.trace.some((e) => e.field === 'blocked')).toBe(true);
    expect(l.stages.discover).toBe(NOW.toISOString());
  });

  it('grokActivity: dedupes, stays newest first, and the trail is rebuilt (never duplicated)', () => {
    const l = {};
    expect(mergeGrokActivity(l, [{ date: '2026-12-01', text: 'a', url: 'https://x.com/a/status/1' }, { date: '2026-12-09', text: 'b', url: 'https://x.com/a/status/2/' }])).toBe(2);
    expect(mergeGrokActivity(l, [{ date: '2026-12-09', text: 'b again', url: 'https://x.com/a/status/2' }])).toBe(0);
    expect(l.grokActivity.map((e) => e.date)).toEqual(['2026-12-09', '2026-12-01']);
    expect(l.trace.filter((e) => e.stage === ACTIVITY_STAGE)).toHaveLength(2);
    const fresh = { trace: [{ stage: 'people', field: 'owner', layer: 'x', result: 'none' }] };
    carryGrokActivity(fresh, l.grokActivity);
    carryGrokActivity(fresh, l.grokActivity);
    expect(fresh.grokActivity).toHaveLength(2);
    expect(fresh.trace.filter((e) => e.stage === ACTIVITY_STAGE)).toHaveLength(2);
    expect(fresh.trace.filter((e) => e.stage === 'people')).toHaveLength(1);
  });
});

describe('lender job options', () => {
  it('a lender run can send a discovery batch and use pending candidates', async () => {
    const { lenderJobInput } = await import('../../src/jobs.js');
    expect(lenderJobInput({ name: 'x', states: 'MS' }).value).toMatchObject({ grokDiscover: false, grokDiscoverDays: 7, useGrokCandidates: true });
    expect(lenderJobInput({ name: 'x', states: 'MS', grokDiscover: true, grokDiscoverDays: 400, useGrokCandidates: false }).value).toMatchObject({ grokDiscover: true, grokDiscoverDays: 90, useGrokCandidates: false });
    expect(lenderJobInput({ name: 'x', states: 'MS', grokDiscover: true, grokMode: 'off' }).value.grokDiscover).toBe(false);
    expect(lenderJobInput({ name: 'x', onlyGold: true, grokDiscover: true }).value.grokDiscover).toBe(false);
  });
});

describe('pipeline: candidates join discovery', () => {
  beforeAll(() => { tempRunsDir(); });
  it('adds candidate lenders to the directory finds; the directory record wins on the same domain', async () => {
    const { modules } = stubModules();
    const cNew = candidateToLender(validateDiscoveryItem(item(), { now: NOW, runId: 'r' }).candidate);
    const cDup = candidateToLender(validateDiscoveryItem(item({ company: 'Sunshine PL', website: 'https://sunshinepl.com', hqState: 'FL', phone: null }), { now: NOW, runId: 'r' }).candidate);
    const cKnown = candidateToLender(validateDiscoveryItem(item({ company: 'Known One Lending', website: 'https://known1.com', phone: null }), { now: NOW, runId: 'r' }).candidate);
    const state = await runLenderPipeline({ log: () => {}, grok: { mode: 'off' }, name: 'cands', states: ['FL', 'ID'], limit: 10, modules, candidates: [cNew, cDup, cKnown], excludeIds: new Set(['known1.com']), stages: ['discover'] });
    expect(state.lenders.map((l) => l.id)).toContain('boisebridge.com');
    expect(state.lenders.map((l) => l.id)).not.toContain('known1.com');
    const sun = state.lenders.find((l) => l.id === 'sunshinepl.com');
    expect(sun.company).toBe('Sunshine Private Lending LLC');
    expect(sun.discoveredFrom.map((d) => d.source)).toContain('grok_discovery');
    expect(state.stageStats.discover).toMatchObject({ grokCandidates: 2, grokCandidatesNew: 1 });
  });
});

// ---------- persistence + receive (Lead Finder DB = in-memory fake PostgREST) ----------

const DB_ENV = { LEADFINDER_DB_URL: 'https://x.db.example.test', LEADFINDER_DB_SECRET_KEY: 'sk_test' };
const WS = '0f0f0f0f-1111-2222-3333-444444444444';
const GROK_ENV = { GROK_BOT_WEBHOOK_URL: 'https://grok.example/hook', GROK_BOT_KEY: 'routine-key-0123456789', LEADGEN_PUBLIC_URL: 'https://leadgen.example' };
let fake; let db;

function knownLead() {
  return {
    workspace_uuid: WS, id: 'peaklending.com', company: 'Peak Lending', domain: 'peaklending.com', state: 'ID', phone: '+12085550000', owner_phone: null,
    data: { id: 'peaklending.com', company: 'Peak Lending', decisionMaker: { name: 'Al Peak', confirmed: true }, trace: [{ stage: 'people', field: 'owner', layer: 'site', result: 'found' }] },
    sales_status: 'called',
  };
}

describe('discovery runs in the Lead Finder DB', () => {
  beforeAll(async () => {
    fake = createFakePostgrest('db.example.test');
    fake.tables.lender_leads = [knownLead()];
    await connect({ url: DB_ENV.LEADFINDER_DB_URL, key: 'sk_test', fetchImpl: fake.fetchImpl });
    db = leadDb({ env: DB_ENV, fetchImpl: fake.fetchImpl });
  });
  afterAll(async () => { await disconnect(); });

  let token; let runId;
  it('webhook mode: stores the run (token only hashed) and sends the job with the routine key', async () => {
    let sent = null;
    const fetchImpl = async (url, init) => { sent = { url, init }; return { ok: true, status: 200, text: async () => '' }; };
    const run = await startGrokDiscovery({ workspaceUuid: WS, createdBy: 'a@b.c', input: { states: ['ID'], sinceDays: 7 }, env: GROK_ENV, fetchImpl, leadDbImpl: db });
    expect(run).toMatchObject({ status: 'sent', mode: 'webhook', states: ['ID'], sinceDays: 7 });
    expect(sent.url).toBe('https://grok.example/hook');
    expect(sent.init.headers.Authorization).toBe('Bearer routine-key-0123456789');
    const job = JSON.parse(sent.init.body);
    expect(job.kind).toBe('discovery');
    expect(job.reportTo).toBe('https://leadgen.example/api/lender/grok-report');
    expect(job.settings.knownDomains).toEqual(['peaklending.com']);
    token = job.reportHeader.replace('Authorization: Bearer ', '');
    runId = job.runId;
    const row = fake.tables.app_jobs.find((r) => r.id === runId);
    expect(row).toMatchObject({ type: 'grok_discovery', workspace_uuid: WS, status: 'sent' });
    expect(row.options.tokenHash).toBe(sha(token));
    expect(JSON.stringify(fake.tables)).not.toContain(token);
    expect(JSON.stringify(fake.tables)).not.toContain('routine-key-0123456789');
    expect(run.prompt).not.toContain(token);
  });

  it('receives the report once: known lender gets dated evidence, new lender becomes a pending candidate, junk is rejected', async () => {
    const body = { runId, summary: 'searched X + web for ID', items: [
      item(),
      { company: 'Peak Lending', website: 'https://peaklending.com', hqState: 'ID', evidence: [{ date: daysAgo(3), text: 'Closed a $300k bridge loan in Nampa', url: 'https://x.com/peak/status/7' }], sourceUrl: 'https://x.com/peak/status/7' },
      { company: 'Kiavi', website: 'https://kiavi.com', sourceUrl: 'https://kiavi.com' },
      { company: 'No Source Lending' },
      'garbage', // dropped by the parser (not an object)
    ] };
    await expect(receiveGrokDiscoveryReport(body, 'wrong-token', { now: NOW, leadDbImpl: db })).rejects.toMatchObject({ status: 401 });
    await expect(receiveGrokDiscoveryReport({ ...body, runId: crypto.randomUUID() }, token, { now: NOW, leadDbImpl: db })).rejects.toMatchObject({ status: 401 });
    const r = await receiveGrokDiscoveryReport(body, token, { now: NOW, leadDbImpl: db });
    expect(r).toMatchObject({ ok: true, discovery: true, status: 'done', items: 4, accepted: 2, new: 1, known: 1, repeat: 0, rejected: 2, evidenceAdded: 2 });

    // known lender: evidence + trail added, nothing else changed
    const lead = fake.tables.lender_leads[0];
    expect(lead.data.grokActivity).toEqual([expect.objectContaining({ date: daysAgo(3), url: 'https://x.com/peak/status/7', runId, matchedBy: 'domain' })]);
    expect(lead.data.trace.filter((e) => e.stage === ACTIVITY_STAGE)).toHaveLength(1);
    expect(lead.data.decisionMaker).toEqual({ name: 'Al Peak', confirmed: true });
    expect(lead.sales_status).toBe('called');

    const run = await findDiscoveryRun(runId);
    expect(run.status).toBe('done');
    expect(run.stats.rejectedList).toEqual([{ company: 'Kiavi', reason: expect.stringMatching(/big \/ national lender/) }, { company: 'No Source Lending', reason: 'no source page' }]);
    expect(run.stats.summary).toBe('searched X + web for ID');
    const rows = await candidateRows(WS, { runIds: [runId] });
    expect(rows.map((x) => x.data.status).sort()).toEqual(['known', 'new']);

    // one-time
    expect(await receiveGrokDiscoveryReport(body, token, { now: NOW, leadDbImpl: db })).toEqual({ ok: true, already: true });
  });

  it('keeps DB-only activity when the run is synced again', async () => {
    const rows = [{ id: 'peaklending.com', data: { id: 'peaklending.com', trace: [] } }, { id: 'other.com', data: {} }];
    await db.keepGrokActivity(WS, rows);
    expect(rows[0].data.grokActivity).toHaveLength(1);
    expect(rows[0].data.trace).toHaveLength(1);
    expect(rows[1].data.grokActivity).toBeUndefined();
  });

  it('a repeat in a later run merges into the pending candidate instead of adding a second one', async () => {
    const run = await startGrokDiscovery({ workspaceUuid: WS, input: { states: ['ID'] }, mode: 'manual', env: {}, leadDbImpl: db });
    expect(run).toMatchObject({ status: 'waiting_manual', mode: 'manual' });
    expect(run.prompt).toContain('Answer with ONE JSON object only');
    expect(fake.tables.app_jobs.find((r) => r.id === run.id).options.tokenHash).toBeNull();
    // a manual run has no token: the public endpoint refuses it
    await expect(receiveGrokDiscoveryReport({ runId: run.id, items: [] }, 'anything', { now: NOW, leadDbImpl: db })).rejects.toMatchObject({ status: 401 });
    await expect(importGrokDiscoveryReport(WS, run.id, { runId: crypto.randomUUID(), items: [] }, { now: NOW, leadDbImpl: db })).rejects.toMatchObject({ status: 400 });
    await expect(importGrokDiscoveryReport('other-ws', run.id, '{"items":[]}', { now: NOW, leadDbImpl: db })).rejects.toMatchObject({ status: 404 });
    const answer = '```json\n' + JSON.stringify({ summary: 'ok', items: [item({ website: null, phone: null, company: 'Boise Bridge Capital', evidence: [{ date: daysAgo(1), text: 'Funded a DSCR loan in Eagle', url: 'https://x.com/boisebridge/status/4' }] })] }) + '\n```';
    const r = await importGrokDiscoveryReport(WS, run.id, answer, { now: NOW, leadDbImpl: db });
    expect(r).toMatchObject({ new: 0, repeat: 1, known: 0, evidenceAdded: 1 });
    const pending = (await candidateRows(WS)).filter((x) => x.data.status === 'new');
    expect(pending).toHaveLength(1);
    expect(pending[0].data.evidence.map((e) => e.url)).toEqual(['https://x.com/boisebridge/status/4', 'https://x.com/boisebridge/status/2']);
    await expect(importGrokDiscoveryReport(WS, run.id, answer, { now: NOW, leadDbImpl: db })).rejects.toMatchObject({ status: 409 });
  });

  it('the next lender run for that state picks the candidate up once', async () => {
    expect(await pendingCandidates(WS, { states: ['TX'] })).toHaveLength(0);
    expect(await pendingCandidates(WS, { states: ['FL'], excludeIds: new Set() })).toHaveLength(0);
    const picked = await pendingCandidates(WS, { states: ['MT'] }); // lendsIn
    expect(picked).toHaveLength(1);
    expect(picked[0].lender).toMatchObject({ id: 'boisebridge.com', company: 'Boise Bridge Capital LLC' });
    expect(picked[0].lender.grokActivity).toHaveLength(2);
    expect(await pendingCandidates(WS, { states: ['ID'], excludeIds: new Set(['boisebridge.com']) })).toHaveLength(0);
    expect(await markCandidatesPicked(picked, 'job-1')).toBe(1);
    expect(await markCandidatesPicked(picked, 'job-2')).toBe(0);
    expect(await pendingCandidates(WS, { states: ['ID'] })).toHaveLength(0);
    const row = (await candidateRows(WS)).find((x) => x.data.status === 'picked');
    expect(row.data.pickedBy).toBe('job-1');
  });

  it('without the leads table configured, everything is a candidate and the reason is saved', async () => {
    const run = await startGrokDiscovery({ workspaceUuid: WS, input: { cities: 'Jackson, MS' }, mode: 'manual', env: {}, leadDbImpl: leadDb({ env: {} }) });
    const r = await importGrokDiscoveryReport(WS, run.id, { items: [item({ company: 'Magnolia Private Money', website: 'https://magnoliapm.com', hqCity: 'Jackson', hqState: 'MS', phone: null })] }, { now: NOW, leadDbImpl: leadDb({ env: {} }) });
    expect(r).toMatchObject({ new: 1, known: 0, knownError: expect.stringMatching(/not configured/) });
  });
});

// ---------- HTTP routes ----------

describe('Grok discovery API', () => {
  let app; let auth; let base; let f;
  const ADMIN = { email: 'admin@example.com', password: 'admin-pass-123' };
  beforeAll(async () => {
    await disconnect();
    f = createFakePostgrest('db.example.test');
    Object.assign(config, { jwtSecret: 'test-secret', encryptionKey: 'a'.repeat(64), adminEmail: ADMIN.email, adminPassword: ADMIN.password, defaultDailyQuota: 100 });
    await connect({ url: DB_ENV.LEADFINDER_DB_URL, key: 'sk_test', fetchImpl: f.fetchImpl });
    await seedAdmin();
    app = createApp();
    const admin = (await request(app).post('/api/auth/login').send({ kind: 'admin', ...ADMIN })).body.token;
    const w = (await request(app).post('/api/admin/workspaces').set({ authorization: `Bearer ${admin}` }).send({ name: 'Alpha' })).body;
    const login = (await request(app).post('/api/auth/login').send({ kind: 'user', ...w.credentials })).body;
    auth = { authorization: `Bearer ${login.token}` };
    base = `/api/workspaces/${w.uuid}`;
  }, 60000);
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => { await disconnect(); });

  it('starts a manual run, lists it, imports the answer, shows its lenders; the report endpoint routes discovery runs', async () => {
    vi.stubEnv('GROK_BOT_WEBHOOK_URL', ''); vi.stubEnv('LEADFINDER_DB_URL', ''); vi.stubEnv('LEADFINDER_DB_SECRET_KEY', '');
    expect((await request(app).post(`${base}/lender/grok-discovery`).set(auth).send({ states: 'QQ' })).status).toBe(400);
    const created = await request(app).post(`${base}/lender/grok-discovery`).set(auth).send({ states: 'MS, WV', sinceDays: 14 });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ status: 'waiting_manual', mode: 'manual', states: ['MS', 'WV'], sinceDays: 14 });
    expect(created.body.prompt).toContain('last 14 days');
    expect(created.body.tokenHash).toBeUndefined();

    const list = await request(app).get(`${base}/lender/grok-discovery`).set(auth);
    expect(list.body).toMatchObject({ mode: 'manual', pending: 0 });
    expect(list.body.runs[0]).toMatchObject({ id: created.body.id, status: 'waiting_manual' });
    expect(JSON.stringify(list.body)).not.toContain('tokenHash');
    // discovery runs are not searches
    expect((await request(app).get(`${base}/jobs`).set(auth)).body.some((j) => j.id === created.body.id)).toBe(false);

    const today = new Date();
    const answer = JSON.stringify({ runId: created.body.id, summary: 'done', items: [item({ company: 'Delta Hard Money', website: 'https://deltahm.com', hqCity: 'Jackson', hqState: 'MS', phone: null, evidence: [{ date: daysAgo(1, today), text: 'Now lending in Mississippi', url: 'https://x.com/deltahm/status/1' }], sourceUrl: 'https://x.com/deltahm/status/1' })] });
    const imp = await request(app).post(`${base}/lender/grok-discovery/${created.body.id}/import`).set(auth).send({ answer });
    expect(imp.status).toBe(200);
    expect(imp.body).toMatchObject({ new: 1, status: 'done' });
    const detail = await request(app).get(`${base}/lender/grok-discovery/${created.body.id}`).set(auth);
    expect(detail.body.lenders[0]).toMatchObject({ status: 'new', company: 'Delta Hard Money', domain: 'deltahm.com', hqState: 'MS' });
    expect(detail.body.summary).toBe('done');
    expect((await request(app).get(`${base}/lender/grok-discovery/${crypto.randomUUID()}`).set(auth)).status).toBe(404);

    // webhook run through the public report endpoint
    vi.stubEnv('GROK_BOT_WEBHOOK_URL', 'https://grok.example/hook'); vi.stubEnv('GROK_BOT_KEY', 'k-0123456789'); vi.stubEnv('LEADGEN_PUBLIC_URL', 'https://leadgen.example');
    let job = null;
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (url, init) => {
      if (String(url).startsWith('https://grok.example/')) { job = JSON.parse(init.body); return { ok: true, status: 200, text: async () => '' }; }
      return realFetch(url, init);
    });
    const sent = await request(app).post(`${base}/lender/grok-discovery`).set(auth).send({ cities: 'Boise, ID' });
    expect(sent.body).toMatchObject({ status: 'sent', mode: 'webhook' });
    const tok = job.reportHeader.replace('Authorization: Bearer ', '');
    const report = { runId: job.runId, summary: 'ok', items: [item({ evidence: [{ date: daysAgo(1, today), text: 'Just funded in Boise', url: 'https://x.com/boisebridge/status/9' }] })] };
    expect((await request(app).post('/api/lender/grok-report').set('authorization', 'Bearer nope').send(report)).status).toBe(401);
    const ok = await request(app).post('/api/lender/grok-report').set('authorization', `Bearer ${tok}`).send(report);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, discovery: true, new: 1 });
    expect((await request(app).post('/api/lender/grok-report').set('authorization', `Bearer ${tok}`).send(report)).body).toEqual({ ok: true, already: true });
    expect((await request(app).get(`${base}/lender/grok-discovery`).set(auth)).body.pending).toBe(2);
  });
});
