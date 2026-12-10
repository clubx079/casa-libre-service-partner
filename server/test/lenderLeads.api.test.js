import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { config } from '../src/config.js';
import { connect, disconnect } from '../src/db.js';
import { createApp, seedAdmin } from '../src/app.js';

// Lender leads routes, with the Lead Finder DB replaced by an in-memory fake PostgREST.
let mongo; let app; const ws = {};
const ADMIN = { email: 'admin@example.com', password: 'admin-pass-123' };
const store = [];
const realFetch = globalThis.fetch;

function fakeDb(url, init = {}) {
  const u = new URL(url);
  if (!u.hostname.endsWith('db.example.test')) return realFetch(url, init);
  const wsId = decodeURIComponent((u.search.match(/workspace_uuid=eq\.([^&]+)/) || [])[1] || '');
  const id = decodeURIComponent((u.search.match(/[?&]id=eq\.([^&]+)/) || [])[1] || '');
  let rows = store.filter((r) => r.workspace_uuid === wsId && (!id || r.id === id));
  let body = rows;
  if (u.pathname.endsWith('/lender_lead_runs')) body = [];
  if (init.method === 'PATCH') { rows.forEach((r) => Object.assign(r, JSON.parse(init.body))); body = rows; }
  return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(body) });
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  Object.assign(config, { jwtSecret: 'test-secret', encryptionKey: 'a'.repeat(64), adminEmail: ADMIN.email, adminPassword: ADMIN.password, defaultDailyQuota: 100 });
  await connect(mongo.getUri('leadgen-lender-test'));
  await seedAdmin();
  app = createApp();
  const admin = (await request(app).post('/api/auth/login').send({ kind: 'admin', ...ADMIN })).body.token;
  for (const name of ['Alpha', 'Beta']) {
    const w = (await request(app).post('/api/admin/workspaces').set({ authorization: `Bearer ${admin}` }).send({ name })).body;
    const login = (await request(app).post('/api/auth/login').send({ kind: 'user', ...w.credentials })).body;
    ws[name] = { uuid: w.uuid, token: login.token };
  }
  store.push(
    { workspace_uuid: ws.Alpha.uuid, id: 'tusker.com', company: 'Tusker', grade: 'A', points: 80, csv: { 'First Name': 'Alan' }, sales_status: 'new' },
    { workspace_uuid: ws.Beta.uuid, id: 'other.com', company: 'Other', grade: 'B', points: 50, csv: { 'First Name': 'Bo' }, sales_status: 'new' },
  );
}, 120000);

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
afterAll(async () => { await disconnect(); await mongo?.stop(); });

const get = (name, path) => request(app).get(`/api/workspaces/${ws[name].uuid}${path}`).set({ authorization: `Bearer ${ws[name].token}` });
const withDb = () => { vi.stubEnv('LEADFINDER_DB_URL', 'https://aa.db.example.test'); vi.stubEnv('LEADFINDER_DB_SECRET_KEY', 'sk_test'); vi.stubGlobal('fetch', fakeDb); };

describe('lender leads API', () => {
  it('says not configured without the DB env', async () => {
    vi.stubEnv('LEADFINDER_DB_URL', ''); vi.stubEnv('LEADFINDER_DB_SECRET_KEY', '');
    const r = await get('Alpha', '/lender/leads');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ configured: false, leads: [], runs: [] });
  });

  it('each workspace sees only its own leads', async () => {
    withDb();
    expect((await get('Alpha', '/lender/leads')).body.leads.map((l) => l.id)).toEqual(['tusker.com']);
    expect((await get('Beta', '/lender/leads')).body.leads.map((l) => l.id)).toEqual(['other.com']);
    expect((await get('Beta', '/lender/leads/tusker.com')).status).toBe(404);
    // A token from another workspace is refused outright.
    const cross = await request(app).get(`/api/workspaces/${ws.Alpha.uuid}/lender/leads`).set({ authorization: `Bearer ${ws.Beta.token}` });
    expect(cross.status).toBe(403);
  });

  it('saves sales status and note with who did it, and validates the status', async () => {
    withDb();
    const url = `/api/workspaces/${ws.Alpha.uuid}/lender/leads/tusker.com`;
    const auth = { authorization: `Bearer ${ws.Alpha.token}` };
    expect((await request(app).patch(url).set(auth).send({ status: 'bogus' })).status).toBe(400);
    const r = await request(app).patch(url).set(auth).send({ status: 'interested', note: 'call Monday' });
    expect(r.status).toBe(200);
    expect(r.body.saved).toMatchObject({ sales_status: 'interested', sales_note: 'call Monday' });
    expect(r.body.saved.sales_updated_by).toMatch(/@leadgen\.workspace$/);
  });

  it('exports CSV for the selected ids and for the whole workspace', async () => {
    withDb();
    const r = await request(app).post(`/api/workspaces/${ws.Alpha.uuid}/lender/leads/export`).set({ authorization: `Bearer ${ws.Alpha.token}` }).send({ ids: ['tusker.com'] });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/csv/);
    expect(r.headers['content-disposition']).toMatch(/lender-leads-alpha-/);
    expect(r.text).toContain('First Name,Sales Status');
    expect(r.text).toContain('Alan');
    expect(r.text).not.toContain('Bo');
    const all = await request(app).get(`/api/workspaces/${ws.Beta.uuid}/lender/leads.csv?token=${encodeURIComponent(ws.Beta.token)}`);
    expect(all.status).toBe(200);
    expect(all.text).toContain('Bo');
    expect(all.text).not.toContain('Alan');
    expect((await request(app).post(`/api/workspaces/${ws.Alpha.uuid}/lender/leads/export`).set({ authorization: `Bearer ${ws.Alpha.token}` }).send({ ids: [] })).status).toBe(400);
  });
});
