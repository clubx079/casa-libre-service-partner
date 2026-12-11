import { describe, it, expect, beforeAll } from 'vitest';
import { enrichOptions, selectSeeds, seedsFromRows, recordFromRow, prepareSeed, mergeEnriched, recordEnrichment, leadMissing, enrichCoverage } from '../../src/lender/enrich.js';
import { runLenderPipeline } from '../../src/lender/pipeline.js';
import { leadDb, toLeadRow, applyEnrichSync } from '../../src/lender/leadDb.js';
import { lenderJobInput } from '../../src/jobs.js';
import { newLender } from '../../src/lender/schema.js';
import { createFakePostgrest } from '../helpers/fakePostgrest.js';
import { tempRunsDir } from './helpers.js';

beforeAll(() => { tempRunsDir(); });

const NOW = new Date('2026-12-11T12:00:00Z');
const WS = 'w-enrich';

// A hand-imported lead: owner from the list (one source), published owner email, owner direct line, Grok activity.
function importedLender(o = {}) {
  return newLender({
    id: 'acme.com', company: 'Acme Capital', website: 'https://acme.com', domain: 'acme.com', hq: { city: 'Miami', state: 'FL' },
    type: 'direct_lender',
    decisionMaker: { name: 'Ann Fox', title: 'Founder', firstName: 'Ann', lastName: 'Fox', confirmed: false, sources: [{ source: 'hamza_manual_2026_12_10', url: 'https://acme.com/about', detail: 'Hamza manual research list: name and title from the cited pages' }] },
    people: [{ name: 'Ann Fox', title: 'Founder', confirmed: false, sources: [{ source: 'hamza_manual_2026_12_10', url: 'https://acme.com/about', detail: 'Hamza manual research list: name and title from the cited pages' }] }],
    contacts: {
      owner: { email: { value: 'ann@acme.com', status: 'unknown', source: 'published', url: 'https://acme.com/about' }, phone: { value: '(305) 555-0101', e164: '+13055550101', source: 'hamza_manual_2026_12_10', url: 'https://acme.com/about', confidence: 'confirmed' } },
      business: { emails: [], phones: [{ value: '(305) 555-0100', e164: '+13055550100', source: 'hamza_manual_2026_12_10', url: 'https://acme.com/contact' }], whatsapp: [] },
    },
    score: { grade: 'A', points: 80, reasons: ['initial grade A'] },
    stages: { discover: '2026-12-10T00:00:00Z', qualify: null },
    imports: [{ source: 'hamza_manual_2026_12_10', ref: 'L1', fields: ['new lead'] }],
    grokActivity: [{ date: '2026-12-01', text: 'Funded a flip', url: 'https://x.com/acme/1' }],
    ...o,
  });
}
const qualified = (o = {}) => newLender({
  id: 'bravo.com', company: 'Bravo Lending', website: 'https://bravo.com', hq: { state: 'TX' }, type: 'direct_lender',
  stages: { discover: '2026-11-01T00:00:00Z', qualify: '2026-11-01T00:00:00Z', signals: '2026-11-01T00:00:00Z', score: '2026-11-01T00:00:00Z', people: '2026-11-01T00:00:00Z', contacts: '2026-11-01T00:00:00Z', grok: '2026-11-02T00:00:00Z' },
  score: { grade: 'B', points: 55, reasons: [], caps: ['no decision maker'] },
  linkedin: { company: null, owner: { url: 'https://www.linkedin.com/in/old-owner', confidence: 'likely', source: 'search' } },
  ...o,
});
const rowOf = (l, extra = {}) => ({ ...toLeadRow(l, { workspaceUuid: WS, runName: extra.run_name || 'run-1', jobId: 'old-job', rank: 7 }), sales_status: 'interested', ...extra });

describe('enrich options', () => {
  it('validates and defaults', () => {
    expect(enrichOptions({}).value).toEqual({ grades: ['A', 'B'], runs: null, missing: [], staleDays: 7, limit: 100 });
    expect(enrichOptions(true).value.grades).toEqual(['A', 'B']);
    expect(enrichOptions({ grades: 'a,c', missing: 'owner_phone,whatsapp', staleDays: 0, limit: 5000, runs: 'hamza_manual' }).value).toEqual({ grades: ['A', 'C'], runs: 'hamza_manual', missing: ['owner_phone', 'whatsapp'], staleDays: 0, limit: 1000 });
    expect(enrichOptions({ grades: ['D'] }).error).toMatch(/A, B, C/);
    expect(enrichOptions({ missing: ['fax'] }).error).toMatch(/unknown "fax"/);
    expect(enrichOptions({ staleDays: -1 }).error).toBeTruthy();
  });
  it('a job with enrich needs no states or name', () => {
    const v = lenderJobInput({ enrich: { grades: ['A'], runs: 'hamza_manual' }, limit: 20 }).value;
    expect(v).toMatchObject({ name: 'enrich', states: [], skipKnown: false, useGrokCandidates: false, grokDiscover: false, enrich: { grades: ['A'], runs: 'hamza_manual', limit: 20 } });
    expect(lenderJobInput({ enrich: { grades: 'Z' } }).error).toBeTruthy();
  });
});

describe('picking leads', () => {
  const rows = () => [
    rowOf(importedLender(), { run_name: 'hamza_manual_2026_12_10' }),
    rowOf(qualified()),
    rowOf(qualified({ id: 'cee.com', company: 'Cee', website: 'https://cee.com', score: { grade: 'C', points: 10 } })),
    rowOf(qualified({ id: 'blk.com', company: 'Blocked', website: 'https://blk.com', blocked: 'broker' })),
    rowOf(qualified({ id: 'fresh.com', company: 'Fresh', website: 'https://fresh.com', score: { grade: 'A', points: 90 }, enrichment: { enrichedAt: '2026-12-09T00:00:00Z', runs: 1, history: [] } })),
  ];
  it('filters grade, blocked, run prefix, staleDays, missing; orders A first', () => {
    const o = enrichOptions({}).value;
    expect(selectSeeds(rows(), o, NOW).map((x) => x.lender.id)).toEqual(['acme.com', 'bravo.com']);
    expect(selectSeeds(rows(), { ...o, staleDays: 0 }, NOW).map((x) => x.lender.id)).toEqual(['fresh.com', 'acme.com', 'bravo.com']);
    expect(selectSeeds(rows(), { ...o, runs: 'hamza_manual' }, NOW).map((x) => x.lender.id)).toEqual(['acme.com']);
    expect(selectSeeds(rows(), { ...o, grades: ['C'] }, NOW).map((x) => x.lender.id)).toEqual(['cee.com']);
    // acme has an owner phone; bravo has none
    expect(selectSeeds(rows(), { ...o, missing: ['owner_phone'] }, NOW).map((x) => x.lender.id)).toEqual(['bravo.com']);
    expect(selectSeeds(rows(), { ...o, limit: 1 }, NOW)).toHaveLength(1);
  });
  it('orders by what is missing within a grade', () => {
    const a1 = rowOf(qualified({ id: 'few.com', company: 'Few', website: 'https://few.com', score: { grade: 'A', points: 99 }, decisionMaker: { name: 'Al Bee', title: 'CEO', confirmed: true, sources: [] }, contacts: { owner: { phone: { value: '1', e164: '+13055550001' } } } }));
    const a2 = rowOf(qualified({ id: 'many.com', company: 'Many', website: 'https://many.com', score: { grade: 'A', points: 50 } }));
    expect(selectSeeds([a1, a2], enrichOptions({}).value, NOW).map((x) => x.lender.id)).toEqual(['many.com', 'few.com']);
  });
  it('builds a record from the columns when data is empty', () => {
    const l = recordFromRow({ id: 'col.com', company: 'Col', website: 'https://col.com', grade: 'B', owner_name: 'Jo Doe', owner_title: 'Owner', owner_phone: '+13055551111', owner_email: 'jo@col.com', owner_email_status: 'unknown', phone: '+13055552222', run_name: 'hamza_manual_x', data: null });
    expect(l).toMatchObject({ id: 'col.com', decisionMaker: { name: 'Jo Doe', title: 'Owner', confirmed: false }, score: { grade: 'B' } });
    expect(l.contacts.owner.phone.e164).toBe('+13055551111');
    expect(l.contacts.owner.email).toBeNull(); // no page to cite, not verified: never used
    expect(l.contacts.business.phones[0].e164).toBe('+13055552222');
  });
  it('prepareSeed clears the stages to re-run, keeps qualify, gives hand-research people their title', () => {
    const s = prepareSeed(recordFromRow(rowOf(qualified())), NOW.toISOString());
    expect(s.stages).toMatchObject({ qualify: '2026-11-01T00:00:00Z', signals: null, score: null, people: null, contacts: null, grok: null, rescore: null });
    const i = prepareSeed(importedLender());
    expect(i.stages.qualify).toBeNull();
    expect(leadMissing(i)).toEqual(['owner', 'owner_linkedin', 'whatsapp', 'signals']);
  });
});

describe('mergeEnriched', () => {
  it('never erases what the new run did not find, and lists what it added', () => {
    const old = importedLender();
    const fresh = JSON.parse(JSON.stringify(old));
    fresh.decisionMaker = null; fresh.people = []; fresh.contacts.owner = { email: null, phone: null };
    fresh.imports = undefined; fresh.grokActivity = undefined;
    fresh.contacts.business.whatsapp = [{ value: '(305) 555-0103', e164: '+13055550103', source: 'website', url: 'https://acme.com/contact' }];
    fresh.linkedin = { company: { url: 'https://www.linkedin.com/company/acme', confidence: 'confirmed', source: 'website' }, owner: null };
    fresh.trace = [{ stage: 'contacts', field: 'owner_email', result: 'none' }];
    old.trace = [{ stage: 'import', field: 'owner', result: 'found' }, { stage: 'contacts', field: 'owner_email', result: 'found' }];
    const { merged, added } = mergeEnriched(old, fresh);
    expect(merged.decisionMaker.name).toBe('Ann Fox');
    expect(merged.contacts.owner.email.value).toBe('ann@acme.com');
    expect(merged.contacts.owner.phone.e164).toBe('+13055550101');
    expect(merged.imports).toHaveLength(1);
    expect(merged.grokActivity).toHaveLength(1);
    expect(merged.contacts.business.whatsapp.map((w) => w.e164)).toEqual(['+13055550103']);
    expect(merged.trace.map((e) => e.stage)).toEqual(['contacts', 'import']);
    expect(added).toEqual(expect.arrayContaining(['WhatsApp', 'company LinkedIn']));
    expect(added).not.toContain('owner name');
  });
  it('a confirmed different owner replaces an unconfirmed one; the old contacts stay as company contacts', () => {
    const old = importedLender();
    const fresh = JSON.parse(JSON.stringify(old));
    fresh.decisionMaker = { name: 'Carl Ray', title: 'CEO', confirmed: true, sources: [{ source: 'website', url: 'https://acme.com/team' }, { source: 'sec_form_d', url: 'https://sec.gov/x' }] };
    fresh.contacts.owner = { email: null, phone: null };
    const { merged, added } = mergeEnriched(old, fresh);
    expect(merged.decisionMaker.name).toBe('Carl Ray');
    expect(merged.contacts.owner.phone).toBeNull();
    expect(merged.contacts.business.phones.find((p) => p.e164 === '+13055550101').who).toBe('Ann Fox');
    expect(merged.contacts.business.emails.find((e) => e.value === 'ann@acme.com').who).toBe('Ann Fox');
    expect(merged.people.map((p) => p.name)).toContain('Ann Fox');
    expect(added[0]).toBe('owner changed to Carl Ray');
  });
  it('an unconfirmed different owner does not replace ours', () => {
    const old = importedLender();
    const fresh = JSON.parse(JSON.stringify(old));
    fresh.decisionMaker = { name: 'Carl Ray', title: 'CEO', confirmed: false, sources: [{ source: 'website', url: 'https://acme.com/team' }] };
    const { merged } = mergeEnriched(old, fresh);
    expect(merged.decisionMaker.name).toBe('Ann Fox');
    expect(merged.notes.join(' ')).toMatch(/kept Ann Fox/);
  });
  it('the same address rejected by the mail server is proven wrong; a confirmed owner stays confirmed', () => {
    const old = importedLender({ decisionMaker: { name: 'Ann Fox', title: 'Founder', confirmed: true, sources: [{ source: 'website' }, { source: 'sec_form_d' }] } });
    const fresh = JSON.parse(JSON.stringify(old));
    fresh.decisionMaker.confirmed = false;
    fresh.contacts.owner.email = { value: 'ann@acme.com', status: 'invalid', source: 'published', url: 'https://acme.com/about' };
    const { merged } = mergeEnriched(old, fresh);
    expect(merged.contacts.owner.email.status).toBe('invalid');
    expect(merged.decisionMaker.confirmed).toBe(true);
  });
  it('confirmed LinkedIn beats likely; on a tie ours stays', () => {
    const old = qualified();
    const tie = mergeEnriched(old, { ...JSON.parse(JSON.stringify(old)), linkedin: { owner: { url: 'https://www.linkedin.com/in/new', confidence: 'likely' } } }).merged;
    expect(tie.linkedin.owner.url).toBe('https://www.linkedin.com/in/old-owner');
    const win = mergeEnriched(old, { ...JSON.parse(JSON.stringify(old)), linkedin: { owner: { url: 'https://www.linkedin.com/in/new', confidence: 'confirmed' } } }).merged;
    expect(win.linkedin.owner.url).toBe('https://www.linkedin.com/in/new');
  });
  it('bookkeeping counts runs once per run', () => {
    const r = {};
    recordEnrichment(r, { runName: 'e1', added: ['owner phone'], now: '2026-12-11T00:00:00Z' });
    recordEnrichment(r, { runName: 'e1', added: ['owner LinkedIn'], now: '2026-12-11T05:00:00Z' });
    expect(r.enrichment).toMatchObject({ runs: 1, enrichedAt: '2026-12-11T05:00:00Z', history: [{ run: 'e1', added: ['owner phone', 'owner LinkedIn'] }] });
    recordEnrichment(r, { runName: 'e2', added: [], now: '2026-12-12T00:00:00Z' });
    expect(r.enrichment.runs).toBe(2);
    expect(r.enrichment.history).toHaveLength(2);
  });
});

describe('re-enrich run through the pipeline and the Lead Finder DB (fake)', () => {
  it('re-runs the stages, keeps everything known, records bookkeeping, honours staleDays', async () => {
    const fake = createFakePostgrest('db.example.test');
    const db = leadDb({ env: { LEADFINDER_DB_URL: 'https://x.db.example.test', LEADFINDER_DB_SECRET_KEY: 'sk' }, fetchImpl: fake.fetchImpl });
    await db.upsert({ run: { workspace_uuid: WS, name: 'seed' }, rows: [rowOf(importedLender(), { run_name: 'hamza_manual_2026_12_10' }), rowOf(qualified())] });
    for (const r of fake.tables.lender_leads) r.sales_status = 'interested';

    const calls = { qualify: [], signals: [], score: 0, people: [], contacts: [] };
    const modules = {
      discoverLenders: async () => { throw new Error('discovery must not run'); },
      async qualifyLender(l) { calls.qualify.push(l.id); l.type = 'direct_lender'; return l; },
      async collectSignals(l) { calls.signals.push(l.id); l.signals.gbp = { reviews: 12, rating: 4.9 }; l.signals.googleAds = { running: false }; l.signals.traffic = { tier: 'low' }; return l; },
      async scoreLender(l) { calls.score += 1; l.score = { grade: 'A', points: 70, reasons: ['stub'], caps: [] }; return l; },
      // A people re-run that finds nobody (it would erase the imported owner on its own).
      async findDecisionMaker(l) { calls.people.push(l.id); l.decisionMaker = null; return l; },
      // A contacts re-run that clears the owner contacts it did not find again, and finds a WhatsApp link.
      async findContacts(l) {
        calls.contacts.push(l.id);
        l.contacts.owner.email = null; l.contacts.owner.phone = null;
        l.contacts.business.whatsapp = [{ value: '(305) 555-0103', e164: '+13055550103', source: 'website', url: `${l.website}/contact` }];
        return l;
      },
      recomputeDecisionMaker: null,
    };
    const rows = await db.enrichRows(WS);
    const { seeds, baseline } = seedsFromRows(rows, enrichOptions({ grades: ['A', 'B'] }).value, NOW);
    expect(seeds.map((s) => s.id)).toEqual(['acme.com', 'bravo.com']);
    const state = await runLenderPipeline({ name: 'enrich-test', enrich: true, seedLenders: seeds, baseline, modules, log: () => {}, grok: { mode: 'manual', env: {} } });
    // stages really re-ran; qualify only for the never-qualified record; no discovery
    expect(calls.qualify).toEqual(['acme.com']);
    expect(calls.signals.sort()).toEqual(['acme.com', 'bravo.com']);
    expect(calls.people.sort()).toEqual(['acme.com', 'bravo.com']); // bravo's old "no decision maker" C cap did not skip it
    expect(calls.contacts.sort()).toEqual(['acme.com', 'bravo.com']);
    expect(calls.score).toBe(4); // score + rescore
    expect(state.grok.batches[0].refs.sort()).toEqual(['acme.com', 'bravo.com']); // sent to Grok again
    const acme = state.lenders.find((l) => l.id === 'acme.com');
    expect(acme.decisionMaker.name).toBe('Ann Fox'); // merged back before rescore
    expect(acme.contacts.owner.phone.e164).toBe('+13055550101');

    await db.syncRun({ runDir: state.runDir, workspaceUuid: WS, jobId: 'enrich-job' });
    const stored = await db.rowsWithData(WS, ['acme.com', 'bravo.com']);
    const a = stored.find((r) => r.id === 'acme.com');
    expect(a.run_name).toBe('hamza_manual_2026_12_10'); // still counts as imported
    expect(a.job_id).toBe('old-job');
    expect(a.owner_name).toBe('Ann Fox');
    expect(a.owner_email).toBe('ann@acme.com');
    expect(a.owner_phone).toBe('+13055550101');
    expect(a.data.imports).toHaveLength(1);
    expect(a.data.grokActivity).toHaveLength(1);
    expect(a.data.contacts.business.whatsapp[0]).toMatchObject({ e164: '+13055550103', url: 'https://acme.com/contact' });
    expect(a.data.enrichment).toMatchObject({ runs: 1, history: [{ added: expect.arrayContaining(['WhatsApp', 'reviews']) }] });
    expect(a.csv.WhatsApp).toBe('+13055550103');
    expect(fake.tables.lender_leads.find((r) => r.id === 'acme.com').sales_status).toBe('interested');
    const b = stored.find((r) => r.id === 'bravo.com');
    expect(b.owner_linkedin).toBe('https://www.linkedin.com/in/old-owner');

    // A second sync of the same run (after a Grok answer) does not count a new enrichment.
    await db.syncRun({ runDir: state.runDir, workspaceUuid: WS, jobId: 'enrich-job' });
    expect((await db.rowsWithData(WS, ['acme.com']))[0].data.enrichment.runs).toBe(1);

    // staleDays: just enriched -> skipped; staleDays 0 -> picked again.
    const again = await db.enrichRows(WS);
    expect(selectSeeds(again, enrichOptions({}).value, new Date())).toHaveLength(0);
    expect(selectSeeds(again, enrichOptions({ staleDays: 0 }).value, new Date())).toHaveLength(2);

    const cov = await db.coverage(WS);
    expect(cov).toMatchObject({ total: 2, ownerName: 1, ownerEmail: 1, ownerPhone: 1, whatsapp: 2, enriched: 2, imported: 1 });
  });

  it('applyEnrichSync keeps the stored run name / job / rank', () => {
    const lenders = [importedLender({ contacts: { owner: { email: null, phone: null }, business: { phones: [], emails: [], whatsapp: [] } } })];
    const { meta, added } = applyEnrichSync(lenders, [rowOf(importedLender(), { run_name: 'hamza_manual_x' })], { runName: 'enrich-1' });
    expect(meta.get('acme.com')).toEqual({ run_name: 'hamza_manual_x', job_id: 'old-job', rank: 7 });
    expect(lenders[0].contacts.owner.phone.e164).toBe('+13055550101');
    expect(lenders[0].enrichment.runs).toBe(1);
    expect(added.get('acme.com')).toEqual([]);
  });

  it('coverage counts from stored records', () => {
    const c = enrichCoverage([rowOf(importedLender()), rowOf(qualified()), { ...rowOf(qualified({ id: 'z.com', website: 'https://z.com' })), blocked: 'broker' }]);
    expect(c).toMatchObject({ total: 2, ownerName: 1, ownerConfirmed: 0, ownerEmail: 1, ownerPhone: 1, ownerLinkedin: 1, whatsapp: 0 });
  });
});
