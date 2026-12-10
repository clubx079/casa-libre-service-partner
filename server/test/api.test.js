import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createFakePostgrest } from './helpers/fakePostgrest.js';
import { config } from '../src/config.js';
import { connect, disconnect, usageRepo, dayKey, col } from '../src/db.js';
import { createApp, seedAdmin } from '../src/app.js';

let fakeDb;
let app;
const ADMIN = { email: 'Admin@Example.com', password: 'admin-pass-123' };

beforeAll(async () => {
  fakeDb = createFakePostgrest('app.example.test');
  Object.assign(config, {
    jwtSecret: 'test-secret', encryptionKey: 'a'.repeat(64),
    adminEmail: ADMIN.email, adminPassword: ADMIN.password, defaultDailyQuota: 100,
  });
  await connect({ url: 'https://x.app.example.test', key: 'sk_test', fetchImpl: fakeDb.fetchImpl });
  await seedAdmin();
  app = createApp();
}, 120000);

afterAll(async () => {
  await disconnect();
});

const auth = (t) => ({ authorization: `Bearer ${t}` });

async function adminToken() {
  const r = await request(app).post('/api/auth/login').send({ kind: 'admin', email: 'admin@example.com', password: ADMIN.password });
  expect(r.status).toBe(200);
  return r.body.token;
}

describe('admin portal', () => {
  it('rejects wrong admin passwords and protects admin routes', async () => {
    expect((await request(app).post('/api/auth/login').send({ kind: 'admin', email: ADMIN.email, password: 'nope' })).status).toBe(401);
    expect((await request(app).get('/api/admin/workspaces')).status).toBe(401);
  });

  it('creates a workspace with a uuid, quota and an auto-generated login it can show again', async () => {
    const t = await adminToken();
    const r = await request(app).post('/api/admin/workspaces').set(auth(t)).send({ name: 'Acme Sales', dailyQuota: 250 });
    expect(r.status).toBe(201);
    expect(r.body.uuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.body).toMatchObject({ name: 'Acme Sales', dailyQuota: 250, usedToday: 0, users: 1 });
    expect(r.body.credentials.email).toMatch(/^acme-sales-[0-9a-f]{6}@leadgen\.workspace$/);
    expect(r.body.credentials.password).toHaveLength(14);

    const list = await request(app).get('/api/admin/workspaces').set(auth(t));
    expect(list.body.find((w) => w.uuid === r.body.uuid).credentials).toEqual(r.body.credentials);
    // Stored encrypted, not in plain text.
    const owner = await col('users').findOne({ workspaceUuid: r.body.uuid });
    expect(JSON.stringify(owner)).not.toContain(r.body.credentials.password);
  });

  it('validates input and updates name and quota', async () => {
    const t = await adminToken();
    expect((await request(app).post('/api/admin/workspaces').set(auth(t)).send({ name: '' })).status).toBe(400);
    expect((await request(app).post('/api/admin/workspaces').set(auth(t)).send({ name: 'X', dailyQuota: -1 })).status).toBe(400);
    const { body: ws } = await request(app).post('/api/admin/workspaces').set(auth(t)).send({ name: 'Edit me' });
    expect(ws.dailyQuota).toBe(100);
    const r = await request(app).patch(`/api/admin/workspaces/${ws.uuid}`).set(auth(t)).send({ name: 'Edited', dailyQuota: 42 });
    expect(r.body).toMatchObject({ name: 'Edited', dailyQuota: 42 });
  });

  it('resets the workspace password; the old one stops working', async () => {
    const t = await adminToken();
    const { body: ws } = await request(app).post('/api/admin/workspaces').set(auth(t)).send({ name: 'Reset Co' });
    const r = await request(app).post(`/api/admin/workspaces/${ws.uuid}/reset-password`).set(auth(t));
    expect(r.body.password).not.toBe(ws.credentials.password);
    expect((await request(app).post('/api/auth/login').send(ws.credentials)).status).toBe(401);
    expect((await request(app).post('/api/auth/login').send({ email: ws.credentials.email, password: r.body.password })).status).toBe(200);
  });
});

describe('workspaces are isolated', () => {
  it('a workspace login sees only its own workspace', async () => {
    const t = await adminToken();
    const { body: a } = await request(app).post('/api/admin/workspaces').set(auth(t)).send({ name: 'Tenant A' });
    const { body: b } = await request(app).post('/api/admin/workspaces').set(auth(t)).send({ name: 'Tenant B' });
    const login = await request(app).post('/api/auth/login').send(a.credentials);
    expect(login.body).toMatchObject({ kind: 'user', role: 'owner', workspaceUuid: a.uuid });
    const ta = login.body.token;

    expect((await request(app).get(`/api/workspaces/${a.uuid}`).set(auth(ta))).status).toBe(200);
    expect((await request(app).get(`/api/workspaces/${b.uuid}`).set(auth(ta))).status).toBe(403);
    expect((await request(app).get(`/api/workspaces/${b.uuid}/jobs`).set(auth(ta))).status).toBe(403);
    expect((await request(app).get('/api/admin/workspaces').set(auth(ta))).status).toBe(401);
    expect((await request(app).get(`/api/workspaces/${a.uuid}/jobs`)).status).toBe(401);
  });
});

describe('workspace users', () => {
  it('the owner adds members; members cannot manage users', async () => {
    const t = await adminToken();
    const { body: ws } = await request(app).post('/api/admin/workspaces').set(auth(t)).send({ name: 'Team Co' });
    const owner = (await request(app).post('/api/auth/login').send(ws.credentials)).body.token;

    const add = await request(app).post(`/api/workspaces/${ws.uuid}/users`).set(auth(owner)).send({ email: 'Sam@Team.co', name: 'Sam' });
    expect(add.status).toBe(201);
    expect(add.body.user).toMatchObject({ email: 'sam@team.co', role: 'member' });
    expect(add.body.password).toHaveLength(14);
    expect((await request(app).post(`/api/workspaces/${ws.uuid}/users`).set(auth(owner)).send({ email: 'sam@team.co' })).status).toBe(409);
    expect((await request(app).post(`/api/workspaces/${ws.uuid}/users`).set(auth(owner)).send({ email: 'bad' })).status).toBe(400);

    const member = (await request(app).post('/api/auth/login').send({ email: 'sam@team.co', password: add.body.password })).body.token;
    expect((await request(app).get(`/api/workspaces/${ws.uuid}/users`).set(auth(member))).body).toHaveLength(2);
    expect((await request(app).post(`/api/workspaces/${ws.uuid}/users`).set(auth(member)).send({ email: 'x@y.co' })).status).toBe(403);

    // The generated login can't be removed; a removed member loses access at once.
    const generated = (await request(app).get(`/api/workspaces/${ws.uuid}/users`).set(auth(owner))).body.find((u) => u.generated);
    expect((await request(app).delete(`/api/workspaces/${ws.uuid}/users/${generated.id}`).set(auth(owner))).status).toBe(400);
    expect((await request(app).delete(`/api/workspaces/${ws.uuid}/users/${add.body.user.id}`).set(auth(owner))).status).toBe(200);
    expect((await request(app).get(`/api/workspaces/${ws.uuid}`).set(auth(member))).status).toBe(401);
  });
});

describe('daily quota', () => {
  it('consumes atomically up to the quota and blocks new searches when used up', async () => {
    const t = await adminToken();
    const { body: ws } = await request(app).post('/api/admin/workspaces').set(auth(t)).send({ name: 'Quota Co', dailyQuota: 3 });
    const results = await Promise.all(Array.from({ length: 6 }, () => usageRepo.consume(ws.uuid, 3)));
    expect(results.filter(Boolean)).toHaveLength(3);
    expect(await usageRepo.today(ws.uuid)).toBe(3);

    const owner = (await request(app).post('/api/auth/login').send(ws.credentials)).body.token;
    const info = await request(app).get(`/api/workspaces/${ws.uuid}`).set(auth(owner));
    expect(info.body).toMatchObject({ dailyQuota: 3, usedToday: 3, quotaTimeZone: 'Europe/Berlin' });
    const r = await request(app).post(`/api/workspaces/${ws.uuid}/jobs`).set(auth(owner)).send({ category: 'dentist', location: 'Austin, TX', target: 5 });
    expect(r.status).toBe(429);
    expect(r.body.error).toMatch(/quota of 3 leads is used up/);
  });

  it('uses the Berlin calendar day', () => {
    // 23:30 UTC on Oct 27 is already Oct 28 in Berlin (UTC+1 in winter).
    expect(dayKey(new Date('2026-10-27T23:30:00Z'))).toBe('2026-10-28');
    expect(dayKey(new Date('2026-10-27T22:30:00Z'))).toBe('2026-10-27');
  });
});

describe('deleting a workspace', () => {
  it('removes its users, searches, leads and usage', async () => {
    const t = await adminToken();
    const { body: ws } = await request(app).post('/api/admin/workspaces').set(auth(t)).send({ name: 'Gone Co' });
    await col('jobs').insertOne({ id: 'j1', workspaceUuid: ws.uuid, createdAt: new Date().toISOString() });
    await col('leads').insertOne({ workspaceUuid: ws.uuid, jobId: 'j1', seq: 1, data: {} });
    await usageRepo.consume(ws.uuid, 10);
    expect((await request(app).delete(`/api/admin/workspaces/${ws.uuid}`).set(auth(t))).status).toBe(200);
    for (const c of ['users', 'jobs', 'leads', 'usage']) expect(await col(c).countDocuments({ workspaceUuid: ws.uuid })).toBe(0);
    expect((await request(app).post('/api/auth/login').send(ws.credentials)).status).toBe(401);
  });
});
