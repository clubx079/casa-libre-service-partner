import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { runLenderPipeline, loadStageFns, dedupe, PIPELINE_STAGES } from '../../src/lender/pipeline.js';
import { newLender } from '../../src/lender/schema.js';
import { tempRunsDir, stubModules } from './helpers.js';

let runs;
beforeAll(() => { runs = tempRunsDir(); });

const quiet = { log: () => {}, grok: { mode: 'manual', env: {} } };

describe('runLenderPipeline', () => {
  it('runs every stage with stubs, dedupes, keeps blocked out of the CSV and writes all files', async () => {
    const { modules, calls } = stubModules();
    const seen = [];
    const state = await runLenderPipeline({ ...quiet, name: 'full', states: ['FL', 'TX'], limit: 10, modules, onLender: (l, s) => seen.push(s) });
    expect(state.status).toBe('done');
    const dir = state.runDir;
    expect(dir.startsWith(runs)).toBe(true);
    for (const f of ['state.json', 'leads.csv', 'leads.json', 'report.md', 'grok-job.json', 'grok-job.txt']) expect(fs.existsSync(path.join(dir, f))).toBe(true);
    // 5 discovered, 2 are the same domain -> 4 records, 1 blocked
    expect(state.lenders).toHaveLength(4);
    const sun = state.lenders.find((l) => l.id === 'sunshinepl.com');
    expect(sun.discoveredFrom.map((d) => d.source).sort()).toEqual(['privatelenderlink', 'sfranalytics']);
    expect(calls.qualify).toBe(3); // blocked Kiavi not qualified
    // heavy-ads lender is capped to C by the first score, so people/contacts skip it
    expect(calls.people).toBe(2);
    expect(state.stageStats.people.cappedSkipped).toBe(1);
    for (const s of ['discover', 'qualify', 'signals', 'score', 'people', 'contacts', 'rescore', 'rank']) expect(state.done[s]).toBeTruthy();
    // grok batch written in manual mode, still waiting -> grok not done
    expect(state.grok.batches).toHaveLength(1);
    expect(state.grok.batches[0].status).toBe('waiting_manual');
    expect(state.done.grok).toBeUndefined();
    expect(state.grok.batches[0].refs.sort()).toEqual(['lonestarbridge.com', 'sunshinepl.com']);

    const csv = fs.readFileSync(path.join(dir, 'leads.csv'), 'utf8').replace(/^﻿/, '').split('\r\n');
    expect(csv[0].startsWith('First Name,Last Name,Phone,Email,Company,Title,')).toBe(true);
    expect(csv).toHaveLength(4); // header + 3 non-blocked
    expect(csv[1]).toMatch(/^Maria,Lopez,\+18135550199,maria@sunshinepl\.com,Sunshine Private Lending LLC,Founder & CEO,1,A,/);
    expect(csv[2]).toMatch(/^Tom,Reed,\+15125550102,loans@lonestarbridge\.com,/); // guess owner email never used
    expect(csv.join('\n')).not.toContain('Kiavi');
    const report = fs.readFileSync(path.join(dir, 'report.md'), 'utf8');
    expect(report).toContain('## Blocked reasons');
    expect(report).toContain('big_lender: 1');
    expect(report).toContain('| A | 2 |');
    expect(seen).toContain('people');
  });

  it('resumes without re-running finished stages, and re-runs from a stage', async () => {
    const { modules, calls } = stubModules();
    await runLenderPipeline({ ...quiet, name: 'resume', states: ['FL'], modules });
    const before = { ...calls };
    await runLenderPipeline({ ...quiet, name: 'resume', states: ['FL'], modules });
    expect(calls).toEqual(before);
    await runLenderPipeline({ ...quiet, name: 'resume', states: ['FL'], modules, from: 'signals' });
    expect(calls.discover).toBe(before.discover);
    expect(calls.qualify).toBe(before.qualify);
    expect(calls.signals).toBe(before.signals + 3);
  });

  it('does not send lenders that are already waiting in a Grok batch again', async () => {
    const { modules } = stubModules();
    const a = await runLenderPipeline({ ...quiet, name: 'grokwait', modules });
    expect(a.grok.batches).toHaveLength(1);
    const b = await runLenderPipeline({ ...quiet, name: 'grokwait', modules, from: 'rescore' });
    expect(b.grok.batches).toHaveLength(1);
  });

  it('degrades gracefully when stage modules are missing', async () => {
    const { modules } = stubModules();
    const state = await runLenderPipeline({ ...quiet, name: 'missing', modules: { ...modules, collectSignals: null, findContacts: null } });
    expect(state.missing).toEqual(expect.arrayContaining(['collectSignals', 'findContacts']));
    expect(state.status).toBe('done');
    expect(state.done.signals).toBeUndefined();
    expect(state.done.people).toBeTruthy();
    expect(fs.existsSync(path.join(state.runDir, 'leads.csv'))).toBe(true);
  });

  it('turns stage errors and timeouts into notes', async () => {
    const { modules } = stubModules();
    const state = await runLenderPipeline({
      ...quiet, name: 'errors', lenderTimeoutMs: { signals: 50 },
      modules: { ...modules, qualifyLender: async (l) => { if (l.domain === 'heavyads.com') throw new Error('boom'); l.type = 'direct_lender'; return l; }, collectSignals: (l) => (l.domain === 'lonestarbridge.com' ? new Promise(() => {}) : l) },
    });
    const heavy = state.lenders.find((l) => l.domain === 'heavyads.com');
    expect(heavy.notes).toContain('qualify: boom');
    expect(state.lenders.find((l) => l.domain === 'lonestarbridge.com').notes.some((n) => /signals: timed out/.test(n))).toBe(true);
    expect(state.stageStats.qualify.errors).toBe(1);
  });

  it('stops on the time budget and on cancellation, keeping state for a resume', async () => {
    const { modules } = stubModules();
    const s1 = await runLenderPipeline({ ...quiet, name: 'budget', modules, timeBudgetMs: 0 });
    expect(s1.status).toBe('stopped');
    let n = 0;
    const s2 = await runLenderPipeline({ ...quiet, name: 'cancel', modules, isCancelled: () => (n += 1) > 3 });
    expect(s2.status).toBe('cancelled');
    expect(JSON.parse(fs.readFileSync(path.join(s2.runDir, 'state.json'), 'utf8')).status).toBe('cancelled');
  });

  it('seeds lenders instead of discovering (--only-gold)', async () => {
    const { modules, calls } = stubModules();
    const state = await runLenderPipeline({ ...quiet, name: 'seeded', modules, seedLenders: [{ company: 'Gold One', website: 'https://goldone.com', hq: { state: 'FL' } }] });
    expect(calls.discover).toBe(0);
    expect(state.lenders.map((l) => l.id)).toEqual(['goldone.com']);
    expect(state.stageStats.discover.seeded).toBe(true);
  });

  it('rejects unknown stages and needs a name', async () => {
    await expect(runLenderPipeline({ name: 'x', from: 'nope' })).rejects.toThrow(/unknown stage/);
    await expect(runLenderPipeline({})).rejects.toThrow(/name/);
    expect(PIPELINE_STAGES[0]).toBe('discover');
  });
});

describe('pipeline helpers', () => {
  it('loads the real stage modules when present', async () => {
    const { fns } = await loadStageFns();
    // Builders A/B/C modules exist in this repo now; every function should resolve.
    for (const k of ['discoverLenders', 'qualifyLender', 'collectSignals', 'scoreLender', 'findDecisionMaker', 'findContacts']) expect(typeof fns[k]).toBe('function');
  });

  it('dedupe merges by id', () => {
    const out = dedupe([newLender({ website: 'https://a.com', company: 'A' }), newLender({ website: 'https://www.a.com', hq: { city: 'X' } })]);
    expect(out).toHaveLength(1);
    expect(out[0].hq.city).toBe('X');
  });
});

describe('lender job API (job type "lender")', () => {
  it('validates, queues, reports status and serves the files of a run', async () => {
    const request = (await import('supertest')).default;
    const { createFakePostgrest } = await import('../helpers/fakePostgrest.js');
    const { config } = await import('../../src/config.js');
    const { connect, disconnect } = await import('../../src/db.js');
    const { createApp, seedAdmin } = await import('../../src/app.js');
    const { lenderJobInput } = await import('../../src/jobs.js');
    const { runDirFor, runsDir, saveState } = await import('../../src/lender/export.js');

    expect(lenderJobInput({ name: '', states: 'FL' }).error).toBeTruthy();
    expect(lenderJobInput({ name: 'x', states: 'Florida' }).error).toMatch(/2-letter/);
    expect(lenderJobInput({ name: 'x' }).error).toMatch(/state/);
    expect(lenderJobInput({ name: 'Friday Run!', states: 'fl, tx', limit: 5000 }).value).toMatchObject({ name: 'friday-run', states: ['FL', 'TX'], limit: 1000, grokMode: 'auto' });

    try {
      Object.assign(config, { jwtSecret: 'test-secret', encryptionKey: 'b'.repeat(64), adminEmail: 'a@x.com', adminPassword: 'admin-pass-123' });
      await connect({ url: 'https://x.app.example.test', key: 'sk_test', fetchImpl: createFakePostgrest('app.example.test').fetchImpl });
      await seedAdmin();
      const app = createApp();
      const admin = (await request(app).post('/api/auth/login').send({ kind: 'admin', email: 'a@x.com', password: 'admin-pass-123' })).body.token;
      const ws = (await request(app).post('/api/admin/workspaces').set({ authorization: `Bearer ${admin}` }).send({ name: 'Lenders' })).body;
      const token = (await request(app).post('/api/auth/login').send(ws.credentials)).body.token;
      const auth = { authorization: `Bearer ${token}` };
      const base = `/api/workspaces/${ws.uuid}/lender/jobs`;

      expect((await request(app).post(base).set(auth).send({ name: 'x' })).status).toBe(400);
      expect((await request(app).get(base)).status).toBe(401);

      // A finished run on disk, in the workspace's own runs folder; the job only re-runs "rank" (offline).
      const dir = path.join(runsDir(), ws.uuid, path.basename(runDirFor('apirun')));
      const { modules } = stubModules();
      await runLenderPipeline({ ...quiet, name: 'apirun', runDir: dir, modules });
      const st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
      st.done.grok = st.done.grok || new Date().toISOString();
      saveState(dir, st);

      const created = await request(app).post(base).set(auth).send({ name: 'apirun', states: 'FL', from: 'rank' });
      expect(created.status).toBe(201);
      const id = created.body.id;
      let job;
      for (let i = 0; i < 100; i++) {
        job = (await request(app).get(`${base}/${id}`).set(auth)).body;
        if (['completed', 'failed', 'cancelled'].includes(job.status)) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(job.status).toBe('completed');
      expect(job.stats).toMatchObject({ kept: 3, blocked: 1 });
      expect(job.files['leads.csv']).toBe(true);
      expect(job.run.grok).toHaveLength(1);
      const list = (await request(app).get(base).set(auth)).body;
      expect(list.jobs.map((j) => j.id)).toContain(id);
      // lender runs don't show up in the normal searches list
      expect((await request(app).get(`/api/workspaces/${ws.uuid}/jobs`).set(auth)).body.map((j) => j.id)).not.toContain(id);
      const csv = await request(app).get(`${base}/${id}/leads.csv`).set(auth);
      expect(csv.status).toBe(200);
      expect(csv.text.replace(/^\uFEFF/, '').startsWith('First Name,Last Name,Phone,Email,Company,Title')).toBe(true);
      expect((await request(app).get(`${base}/${id}/results`).set(auth)).body).toHaveLength(4);
      expect((await request(app).get(`${base}/${id}/report.md`).set(auth)).status).toBe(200);
      const imp = await request(app).post(`${base}/${id}/grok-import`).set(auth).send({ answer: JSON.stringify({ items: [{ ref: 'sunshinepl.com', instagramUrl: 'https://instagram.com/sunshinepl' }] }) });
      expect(imp.body).toMatchObject({ ok: true, matched: 1 });
      expect((await request(app).get(`${base}/nope`).set(auth)).status).toBe(404);
    } finally {
      await disconnect();
    }
  }, 120000);
});
