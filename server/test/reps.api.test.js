import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import { createFakePostgrest } from './helpers/fakePostgrest.js';
import { config } from '../src/config.js';
import { connect, disconnect } from '../src/db.js';
import { createApp, seedAdmin } from '../src/app.js';

// Rep batches + call sheets, with the Lead Finder DB replaced by an in-memory fake PostgREST.
let app; const ws = {};
const ADMIN = { email: 'admin@example.com', password: 'admin-pass-123' };
const leadsDb = createFakePostgrest('leads.example.test');
const realFetch = globalThis.fetch;
const routed = (url, init) => (new URL(url).hostname.endsWith('leads.example.test') ? leadsDb.fetchImpl(url, init) : realFetch(url, init));

const lead = (wsUuid, id, o = {}) => ({
  workspace_uuid: wsUuid, id, company: id, domain: id, website: `https://${id}`, grade: 'A', points: 50, state: 'NY', city: null,
  phone: '+12125550100', owner_name: null, blocked: null, sales_status: 'new', rep_batch: null, csv: { Company: id },
  data: { id, company: id, hq: { state: o.state || 'NY' }, contacts: { owner: {}, business: { phones: [{ value: '(212) 555-0100', label: 'office' }] } } },
  ...o,
});

beforeAll(async () => {
  Object.assign(config, { jwtSecret: 'test-secret', encryptionKey: 'a'.repeat(64), adminEmail: ADMIN.email, adminPassword: ADMIN.password, defaultDailyQuota: 100 });
  await connect({ url: 'https://x.app.example.test', key: 'sk_test', fetchImpl: createFakePostgrest('app.example.test').fetchImpl });
  await seedAdmin();
  app = createApp();
  const admin = (await request(app).post('/api/auth/login').send({ kind: 'admin', ...ADMIN })).body.token;
  for (const name of ['Alpha', 'Beta']) {
    const w = (await request(app).post('/api/admin/workspaces').set({ authorization: `Bearer ${admin}` }).send({ name })).body;
    const login = (await request(app).post('/api/auth/login').send({ kind: 'user', ...w.credentials })).body;
    ws[name] = { uuid: w.uuid, token: login.token };
  }
  const t = (leadsDb.tables.lender_leads = []);
  for (let i = 0; i < 25; i++) t.push(lead(ws.Alpha.uuid, `ny${String(i).padStart(2, '0')}.com`, { points: 100 - i }));
  t.push(lead(ws.Alpha.uuid, 'ca.com', { state: 'CA', points: 10, grade: 'B' }));
  t.push(lead(ws.Alpha.uuid, 'worked.com', { sales_status: 'talked', points: 999 }));
  t.push(lead(ws.Beta.uuid, 'beta.com'));
}, 120000);

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
afterAll(async () => { await disconnect(); });

const withDb = () => { vi.stubEnv('LEADFINDER_DB_URL', 'https://aa.leads.example.test'); vi.stubEnv('LEADFINDER_DB_SECRET_KEY', 'sk_test'); vi.stubGlobal('fetch', routed); };
const as = (name) => ({ authorization: `Bearer ${ws[name].token}` });
const url = (name, p) => `/api/workspaces/${ws[name].uuid}${p}`;

describe('rep batches API', () => {
  it('says not configured without the DB env', async () => {
    vi.stubEnv('LEADFINDER_DB_URL', ''); vi.stubEnv('LEADFINDER_DB_SECRET_KEY', '');
    expect((await request(app).get(url('Alpha', '/lender/batches')).set(as('Alpha'))).body).toEqual({ configured: false, batches: [], available: {} });
  });

  it('makes batches of 20 in one time zone and never batches a lead twice', async () => {
    withDb();
    const before = await request(app).get(url('Alpha', '/lender/batches')).set(as('Alpha'));
    expect(before.body.available).toEqual({ Eastern: 25, Pacific: 1 });

    const b1 = await request(app).post(url('Alpha', '/lender/batches')).set(as('Alpha')).send({ timezone: 'Eastern' });
    expect(b1.status).toBe(201);
    expect(b1.body.id).toMatch(/^B01-\d{4}-\d{2}-\d{2}$/);
    expect(b1.body.timezone).toBe('Eastern');
    expect(b1.body.lead_ids).toHaveLength(20);
    expect(b1.body.lead_ids[0]).toBe('ny00.com'); // best first
    expect(b1.body.lead_ids).not.toContain('worked.com');

    const b2 = (await request(app).post(url('Alpha', '/lender/batches')).set(as('Alpha')).send({ timezone: 'Eastern' })).body;
    expect(b2.id).toMatch(/^B02-/);
    expect(b2.lead_ids).toHaveLength(5);
    expect(b2.lead_ids.some((id) => b1.body.lead_ids.includes(id))).toBe(false);

    const none = await request(app).post(url('Alpha', '/lender/batches')).set(as('Alpha')).send({ timezone: 'Eastern' });
    expect(none.status).toBe(400);
    expect(none.body.error).toMatch(/No unbatched leads/);

    // Membership is stored on the lead rows (survives redeploys) and the batch list.
    const stored = leadsDb.tables.lender_leads.filter((r) => r.rep_batch === b1.body.id).map((r) => r.id);
    expect(stored.sort()).toEqual([...b1.body.lead_ids].sort());
    const list = (await request(app).get(url('Alpha', '/lender/batches')).set(as('Alpha'))).body;
    expect(list.batches.map((b) => b.id).sort()).toEqual([b1.body.id, b2.id].sort());
    expect(list.available).toEqual({ Pacific: 1 });
  });

  it('validates input', async () => {
    withDb();
    const post = (body) => request(app).post(url('Alpha', '/lender/batches')).set(as('Alpha')).send(body);
    expect((await post({ timezone: 'Mars' })).status).toBe(400);
    expect((await post({ size: 0 })).status).toBe(400);
    expect((await post({ grades: 'Z' })).status).toBe(400);
  });

  it('serves the call sheet and CSV of a batch, only to its workspace', async () => {
    withDb();
    const b = (await request(app).post(url('Alpha', '/lender/batches')).set(as('Alpha')).send({ timezone: 'Pacific' })).body;
    const sheet = await request(app).get(url('Alpha', `/lender/batches/${b.id}/call-sheet.html?token=${encodeURIComponent(ws.Alpha.token)}`));
    expect(sheet.status).toBe(200);
    expect(sheet.headers['content-type']).toMatch(/text\/html/);
    expect(sheet.text).toContain(`Call sheet ${b.id}`);
    expect(sheet.text).toContain('ca.com');
    expect(sheet.text).toContain('Do Not Call: not scrubbed');
    const csv = await request(app).get(url('Alpha', `/lender/batches/${b.id}/leads.csv`)).set(as('Alpha'));
    expect(csv.status).toBe(200);
    expect(csv.text).toContain('ca.com');
    expect((await request(app).get(url('Beta', `/lender/batches/${b.id}/call-sheet.html`)).set(as('Beta'))).status).toBe(404);
    expect((await request(app).get(url('Alpha', `/lender/batches/${b.id}/call-sheet.html`)).set(as('Beta'))).status).toBe(403);
  });
});
