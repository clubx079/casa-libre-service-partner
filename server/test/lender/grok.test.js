import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import {
  buildGrokJob, grokPrompt, parseGrokReport, applyGrokItem, applyGrokReport, startGrokStage, receiveGrokReport,
  importGrokReport, grokMode, liOwnerUrl, liCompanyUrl, GLOBAL_RULES,
} from '../../src/lender/grok.js';
import { newLender } from '../../src/lender/schema.js';
import { saveState, loadState } from '../../src/lender/export.js';
import { recomputeDecisionMaker } from '../../src/lender/people/index.js';
import { createApp } from '../../src/app.js';
import { tempRunsDir } from './helpers.js';

let runs;
beforeAll(() => { runs = tempRunsDir(); });

const lender = (extra = {}) => newLender({ company: 'Gulf Coast Capital', website: 'https://gulfcoastcap.com', hq: { city: 'Tampa', state: 'FL' }, ...extra });
const web = (url = 'https://gulfcoastcap.com/about') => ({ source: 'website', url });
const item = (extra = {}) => ({ ref: 'gulfcoastcap.com', company: 'Gulf Coast Capital', ...extra });

describe('buildGrokJob', () => {
  it('builds the admin-style job with strict read-only rules and one ref per lender', () => {
    const ls = [lender({ decisionMaker: { name: 'Ann Fox', title: 'Founder', sources: [web()], confirmed: false } }), newLender({ company: 'B Lending', website: 'https://blend.com' })];
    const job = buildGrokJob(ls, { runId: '11111111-2222-3333-4444-555555555555', reportTo: 'https://x/api/lender/grok-report', token: 't0k' });
    expect(job).toMatchObject({ runId: '11111111-2222-3333-4444-555555555555', test: false, reportTo: 'https://x/api/lender/grok-report', reportHeader: 'Authorization: Bearer t0k' });
    expect(job.rules).toEqual(GLOBAL_RULES);
    expect(job.rules.join(' ')).toMatch(/Never send, post/);
    expect(job.settings.lenders.map((l) => l.ref)).toEqual(['gulfcoastcap.com', 'blend.com']);
    expect(job.task).toContain('ref=gulfcoastcap.com');
    expect(job.task).toContain('we think the decision maker is Ann Fox, Founder (please confirm)');
    expect(job.task).toContain('decisionMakerName');
    expect(grokPrompt(job)).toContain('"runId": "11111111-2222-3333-4444-555555555555"');
    expect(() => buildGrokJob([])).toThrow();
  });

  it('mode is manual unless webhook, key and public URL are all set', () => {
    expect(grokMode({})).toBe('manual');
    expect(grokMode({ GROK_BOT_WEBHOOK_URL: 'https://h', GROK_BOT_KEY: 'k'.repeat(20) })).toBe('manual');
    expect(grokMode({ GROK_BOT_WEBHOOK_URL: 'https://h', GROK_BOT_KEY: 'k'.repeat(20), LEADGEN_PUBLIC_URL: 'https://lg' })).toBe('webhook');
  });
});

describe('parseGrokReport', () => {
  it('accepts a pasted answer with code fences and checks the runId', () => {
    const p = parseGrokReport('```json\n{"runId":"11111111-2222-3333-4444-555555555555","summary":"ok","items":[{"ref":"a.com"},null,3]}\n```');
    expect(p).toMatchObject({ runId: '11111111-2222-3333-4444-555555555555', summary: 'ok', failed: false });
    expect(p.items).toHaveLength(1);
    expect(parseGrokReport({ items: [] }).error).toMatch(/runId/);
    expect(parseGrokReport([{ ref: 'a.com' }], { requireRunId: false }).items).toHaveLength(1);
    expect(parseGrokReport('not json').error).toBeTruthy();
  });
  it('validates LinkedIn URL kinds', () => {
    expect(liOwnerUrl('https://www.linkedin.com/in/ann-fox-123?trk=x')).toBe('https://www.linkedin.com/in/ann-fox-123');
    expect(liOwnerUrl('https://www.linkedin.com/company/gulf')).toBeNull();
    expect(liCompanyUrl('https://linkedin.com/company/gulf-coast/')).toBe('https://linkedin.com/company/gulf-coast/');
    expect(liOwnerUrl('https://evil.com/linkedin.com/in/x')).toBeNull();
  });
});

describe('applyGrokItem', () => {
  it('Grok is the second independent source: confirms a website-only decision maker', () => {
    const l = lender({ people: [{ name: 'Ann Fox', title: 'Founder', sources: [web()] }], decisionMaker: { name: 'Ann Fox', firstName: 'Ann', lastName: 'Fox', title: 'Founder', sources: [web()], confirmed: false } });
    const r = applyGrokItem(l, item({ decisionMakerName: 'Ann Fox', decisionMakerTitle: 'Founder & CEO', decisionMakerSourceUrl: 'https://news.example.com/ann', decisionMakerAgrees: true }), { runId: 'r1' });
    expect(l.decisionMaker.confirmed).toBe(true);
    expect(l.decisionMaker.sources.map((s) => s.source)).toEqual(['website', 'grok']);
    expect(r.applied).toContain('decisionMaker confirmed');
    expect(l.grok.runId).toBe('r1');
    expect(l.stages.grok).toBeTruthy();
  });

  it('works the same with builder C\'s recomputeDecisionMaker', () => {
    const l = lender({ people: [{ name: 'Ann Fox', title: 'Founder', sources: [{ source: 'website', url: 'https://gulfcoastcap.com/about', detail: 'Founder' }] }] });
    recomputeDecisionMaker(l);
    expect(l.decisionMaker.confirmed).toBe(false);
    applyGrokItem(l, item({ decisionMakerName: 'Ann Fox', decisionMakerTitle: 'Founder', decisionMakerSourceUrl: 'https://news.example.com/ann' }), { recompute: recomputeDecisionMaker });
    expect(l.decisionMaker.name).toBe('Ann Fox');
    expect(l.decisionMaker.confirmed).toBe(true);
  });

  it('never replaces a confirmed decision maker with a different person', () => {
    const dm = { name: 'Ann Fox', title: 'Founder', sources: [web(), { source: 'sec_form_d', url: 'https://sec/1' }], confirmed: true };
    const l = lender({ decisionMaker: dm, people: [{ name: 'Ann Fox', title: 'Founder', sources: dm.sources }] });
    const r = applyGrokItem(l, item({ decisionMakerName: 'Bob Stone', decisionMakerTitle: 'CEO', decisionMakerSourceUrl: 'https://x.com/bob', decisionMakerAgrees: false }));
    expect(l.decisionMaker.name).toBe('Ann Fox');
    expect(r.conflicts[0]).toMatch(/we have Ann Fox \(confirmed\), Grok says Bob Stone/);
    expect(l.notes.some((n) => n.startsWith('grok: conflict: decision maker'))).toBe(true);
    expect(l.people.map((p) => p.name)).toContain('Bob Stone'); // kept as evidence only
  });

  it('a different name alone does not displace an unconfirmed decision maker either', () => {
    const l = lender({ decisionMaker: { name: 'Ann Fox', title: 'Founder', sources: [web()], confirmed: false }, people: [{ name: 'Ann Fox', title: 'Founder', sources: [web()] }] });
    applyGrokItem(l, item({ decisionMakerName: 'Bob Stone', decisionMakerTitle: 'CEO', decisionMakerSourceUrl: 'https://x.com/bob' }));
    expect(l.decisionMaker.name).toBe('Ann Fox');
    expect(l.notes.some((n) => /conflict/.test(n))).toBe(true);
  });

  it('fills a missing decision maker (unconfirmed) only with a source URL and a leadership title', () => {
    const a = lender();
    applyGrokItem(a, item({ decisionMakerName: 'Bob Stone', decisionMakerTitle: 'Loan Officer', decisionMakerSourceUrl: 'https://x/1' }));
    expect(a.decisionMaker).toBeNull();
    const b = lender();
    applyGrokItem(b, item({ decisionMakerName: 'Bob Stone', decisionMakerTitle: 'President', decisionMakerSourceUrl: 'https://x/1' }));
    expect(b.decisionMaker).toMatchObject({ name: 'Bob Stone', firstName: 'Bob', lastName: 'Stone', confirmed: false });
    const c = lender();
    applyGrokItem(c, item({ decisionMakerName: 'Bob Stone', decisionMakerTitle: 'President' }));
    expect(c.decisionMaker).toBeNull();
    expect(c.notes[0]).toMatch(/without a source URL/);
  });

  it('LinkedIn: agreeing Grok confirms a likely owner profile; a different one is a conflict', () => {
    const dm = { name: 'Ann Fox', title: 'Founder', sources: [web(), { source: 'sec_form_d', url: 's' }], confirmed: true };
    const l = lender({ decisionMaker: dm, linkedin: { owner: { url: 'https://www.linkedin.com/in/annfox', confidence: 'likely', source: 'search' }, company: null } });
    applyGrokItem(l, item({ decisionMakerName: 'Ann Fox', decisionMakerSourceUrl: 'https://a/b', ownerLinkedinUrl: 'https://linkedin.com/in/annfox/', companyLinkedinUrl: 'https://www.linkedin.com/company/gulf-coast-capital' }));
    expect(l.linkedin.owner).toMatchObject({ confidence: 'confirmed', source: 'search+grok' });
    expect(l.linkedin.company).toMatchObject({ confidence: 'likely', source: 'grok' });

    const m = lender({ decisionMaker: dm, linkedin: { owner: { url: 'https://www.linkedin.com/in/annfox', confidence: 'confirmed', source: 'website' }, company: null } });
    applyGrokItem(m, item({ ownerLinkedinUrl: 'https://www.linkedin.com/in/someone-else' }));
    expect(m.linkedin.owner.url).toBe('https://www.linkedin.com/in/annfox');
    expect(m.notes.some((n) => /conflict: owner LinkedIn/.test(n))).toBe(true);

    const n = lender();
    applyGrokItem(n, item({ ownerLinkedinUrl: 'https://www.linkedin.com/in/x' }));
    expect(n.linkedin.owner).toBeNull(); // no decision maker to attach it to
  });

  it('socials, Google Ads, published owner contacts and news', () => {
    const l = lender({ socials: { facebook: 'https://facebook.com/gulfcoast' }, signals: { googleAds: { running: false, evidence: 'ads transparency: 0', url: 'u' } } });
    l.contacts.owner.email = { value: 'ann@gulfcoastcap.com', status: 'guess', source: 'pattern-guess', url: null };
    applyGrokItem(l, item({
      instagramUrl: 'https://instagram.com/gulfcoast', facebookUrl: 'https://facebook.com/other', xUrl: 'https://notx.com/a',
      googleAdsRunning: true, googleAdsSourceUrl: 'https://adstransparency.google.com/?domain=gulfcoastcap.com',
      ownerEmail: 'Ann.Fox@gulfcoastcap.com', ownerEmailSourceUrl: 'https://gulfcoastcap.com/team',
      ownerPhone: '(813) 555-0100', ownerPhoneSourceUrl: 'https://gulfcoastcap.com/team',
      news: [{ date: '2026-10-01', headline: 'Gulf Coast funds $5M', url: 'https://news.example.com/1' }, { headline: 'no url' }],
    }));
    expect(l.socials.instagram).toBe('https://instagram.com/gulfcoast');
    expect(l.socials.facebook).toBe('https://facebook.com/gulfcoast');
    expect(l.socials.x).toBeNull();
    expect(l.signals.googleAds.running).toBe(false); // B's own check wins
    expect(l.notes.some((n) => /conflict: Google Ads/.test(n))).toBe(true);
    expect(l.contacts.owner.email).toMatchObject({ value: 'ann.fox@gulfcoastcap.com', status: 'unknown', source: 'grok_published' });
    expect(l.contacts.owner.phone.e164).toBe('+18135550100');
    expect(l.grok.findings.news).toHaveLength(1);
    expect(l.grok.sources).toContain('https://news.example.com/1');

    const k = lender();
    applyGrokItem(k, item({ googleAdsRunning: 'true', googleAdsEvidence: '8 ads', googleAdsSourceUrl: 'https://adstransparency.google.com/x' }));
    expect(k.signals.googleAds).toMatchObject({ running: true, evidence: 'grok: 8 ads' });
  });

  it('applyGrokReport matches by ref, then by company name', () => {
    const state = { lenders: [lender(), newLender({ company: 'Other Funding', website: 'https://other.com' })] };
    const r = applyGrokReport(state, { runId: 'x', items: [item({ instagramUrl: 'https://instagram.com/a' }), { company: 'Other Funding', instagramUrl: 'https://instagram.com/b' }, { ref: 'nope.com' }] });
    expect(r).toMatchObject({ matched: 2, unknown: ['nope.com'] });
    expect(state.lenders[1].socials.instagram).toBe('https://instagram.com/b');
  });
});

describe('run-level Grok flow', () => {
  function makeRun(name) {
    const runDir = path.join(runs, `2026-12-10-${name}`);
    const state = { name, runDir, done: {}, stageStats: {}, lenders: [
      lender({ score: { grade: 'A', points: 60 }, decisionMaker: { name: 'Ann Fox', title: 'Founder', sources: [web()], confirmed: false } }),
      newLender({ company: 'C Lending', website: 'https://clend.com', score: { grade: 'C', points: 1 } }),
    ], grok: { batches: [] } };
    fs.mkdirSync(runDir, { recursive: true });
    saveState(runDir, state);
    return { runDir, state };
  }

  it('webhook mode: sends the job with the routine key, then accepts the report once with the one-time token', async () => {
    const { runDir, state } = makeRun('webhook');
    let sent = null;
    const fetchImpl = async (url, init) => { sent = { url, init }; return { ok: true, status: 200, text: async () => '' }; };
    const env = { GROK_BOT_WEBHOOK_URL: 'https://grok.example/hook', GROK_BOT_KEY: 'routine-key-0123456789', LEADGEN_PUBLIC_URL: 'https://leadgen.example' };
    const r = await startGrokStage(state, runDir, { env, fetchImpl });
    saveState(runDir, state);
    expect(r.batches).toHaveLength(1);
    expect(r.batches[0].refs).toEqual(['gulfcoastcap.com']); // only A/B
    expect(sent.url).toBe('https://grok.example/hook');
    expect(sent.init.headers.Authorization).toBe('Bearer routine-key-0123456789');
    const job = JSON.parse(sent.init.body);
    expect(job.reportTo).toBe('https://leadgen.example/api/lender/grok-report');
    const token = job.reportHeader.replace('Authorization: Bearer ', '');
    // token only stored hashed, key never written
    const files = fs.readdirSync(runDir).map((f) => fs.readFileSync(path.join(runDir, f), 'utf8')).join('\n');
    expect(files).not.toContain(token);
    expect(files).not.toContain('routine-key-0123456789');

    const body = { runId: job.runId, summary: 'checked 1', items: [item({ decisionMakerName: 'Ann Fox', decisionMakerTitle: 'Founder', decisionMakerSourceUrl: 'https://bizjournals.example/ann' })] };
    const helpers = { recompute: null, scoreLender: async (l) => { l.score = { ...l.score, rescored: true }; return l; } };
    await expect(receiveGrokReport(body, 'wrong', { helpers })).rejects.toMatchObject({ status: 401 });

    // through the HTTP endpoint
    const app = createApp();
    const res = await request(app).post('/api/lender/grok-report').set('authorization', `Bearer ${token}`).send(body);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, matched: 1 });
    const after = loadState(runDir);
    const l = after.lenders.find((x) => x.id === 'gulfcoastcap.com');
    expect(l.decisionMaker.confirmed).toBe(true);
    expect(after.grok.batches[0].status).toBe('done');
    expect(after.done.grok).toBeTruthy();
    expect(fs.existsSync(path.join(runDir, 'leads.csv'))).toBe(true);
    // one-time: a second report is ignored
    expect(await receiveGrokReport(body, token, { helpers })).toEqual({ ok: true, already: true });
    expect((await request(app).post('/api/lender/grok-report').send(body)).status).toBe(401);
  });

  it('manual mode: writes grok-job.json/.txt and imports a pasted answer without runId', async () => {
    const { runDir, state } = makeRun('manual');
    await startGrokStage(state, runDir, { env: {} });
    saveState(runDir, state);
    expect(state.grok.batches[0]).toMatchObject({ mode: 'manual', status: 'waiting_manual', tokenHash: null });
    const txt = fs.readFileSync(path.join(runDir, 'grok-job.txt'), 'utf8');
    expect(txt).toContain('BATCH 1 of 1');
    expect(txt).toContain('ref=gulfcoastcap.com');
    expect(JSON.parse(fs.readFileSync(path.join(runDir, 'grok-job.json'), 'utf8')).batches[0].reportTo).toBeNull();
    const answer = JSON.stringify({ summary: 'ok', items: [item({ companyLinkedinUrl: 'https://www.linkedin.com/company/gulf-coast-capital', companyLinkedinSourceUrl: 'https://gulfcoastcap.com' })] });
    const r = await importGrokReport(runDir, answer, { helpers: { recompute: null, scoreLender: null } });
    expect(r).toMatchObject({ ok: true, matched: 1, applied: 1 });
    const after = loadState(runDir);
    expect(after.lenders[0].linkedin.company.url).toBe('https://www.linkedin.com/company/gulf-coast-capital');
    expect(after.grok.batches[0].status).toBe('done');
  });
});
