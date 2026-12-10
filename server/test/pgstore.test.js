import { describe, it, expect } from 'vitest';
import { createPgStore, filterQuery } from '../src/pgstore.js';
import { createFakePostgrest } from './helpers/fakePostgrest.js';

const make = () => {
  const fake = createFakePostgrest('app.example.test');
  const calls = [];
  const fetchImpl = (url, init) => { calls.push({ url, init }); return fake.fetchImpl(url, init); };
  return { store: createPgStore({ url: 'https://x.app.example.test/rest/v1/', key: 'sk', fetchImpl }), fake, calls };
};

describe('pgstore (Postgres storage over PostgREST)', () => {
  it('builds PostgREST filters', () => {
    expect(filterQuery({ workspaceUuid: 'w1', generated: true, finishedAt: null })).toBe('workspace_uuid=eq.w1&generated=is.true&finished_at=is.null');
    expect(decodeURIComponent(filterQuery({ status: { $in: ['queued', 'running'] } }))).toBe('status=in.("queued","running")');
    expect(decodeURIComponent(filterQuery({ leads: { $lt: 5 } }))).toBe('leads=lt.5');
    expect(decodeURIComponent(filterQuery({ name: 'a,b' }))).toBe('name=eq."a,b"');
    expect(() => filterQuery({ x: { $regex: 'a' } })).toThrow(/unsupported/);
  });

  it('inserts, finds, sorts, counts, updates and deletes with camelCase fields', async () => {
    const { store, fake, calls } = make();
    const users = store.collection('users');
    await users.insertOne({ _id: 'ignored', id: 'u1', workspaceUuid: 'w1', email: 'a@x.com', role: 'owner', generated: true, passwordHash: 'h', createdAt: '2026-01-02' });
    await users.insertOne({ id: 'u2', workspaceUuid: 'w1', email: 'b@x.com', role: 'member', generated: false, passwordHash: 'h', createdAt: '2026-01-01' });
    expect(fake.tables.app_users[0]).toMatchObject({ workspace_uuid: 'w1', password_hash: 'h' });
    expect(fake.tables.app_users[0]._id).toBeUndefined();
    expect(await users.findOne({ workspaceUuid: 'w1', role: 'owner', generated: true })).toMatchObject({ id: 'u1', workspaceUuid: 'w1' });
    expect((await users.find({ workspaceUuid: 'w1' }).sort({ createdAt: 1 }).toArray()).map((u) => u.id)).toEqual(['u2', 'u1']);
    expect((await users.find({ workspaceUuid: 'w1' }).sort({ createdAt: -1 }).limit(1).toArray()).map((u) => u.id)).toEqual(['u1']);
    expect(await users.countDocuments({ workspaceUuid: 'w1' })).toBe(2);
    expect(await users.countDocuments({ workspaceUuid: 'nope' })).toBe(0);
    await expect(users.insertOne({ id: 'u3', workspaceUuid: 'w1', email: 'a@x.com', passwordHash: 'h' })).rejects.toMatchObject({ code: 11000 });

    await users.updateOne({ id: 'u2' }, { $set: { passwordEnc: 'enc' } });
    expect((await users.findOne({ id: 'u2' })).passwordEnc).toBe('enc');
    expect(await store.collection('workspaces').findOneAndUpdate({ uuid: 'none' }, { $set: { name: 'x' } })).toBeNull();
    await expect(users.updateOne({ id: 'u2' }, { $inc: { n: 1 } })).rejects.toThrow(/unsupported/);

    await users.deleteOne({ id: 'u2' });
    expect(await users.countDocuments({})).toBe(1);
    await expect(users.deleteMany({})).rejects.toThrow(/needs a filter/);
    await users.deleteMany({ workspaceUuid: 'w1' });
    expect(fake.tables.app_users).toHaveLength(0);

    // bodyless requests never carry Content-Type (the gateway rejects them)
    for (const c of calls.filter((x) => x.init.body === undefined)) expect(c.init.headers['Content-Type']).toBeUndefined();
    expect(calls[0].url.startsWith('https://x.app.example.test/rest/v1/app_users')).toBe(true);
  });

  it('upserts with $setOnInsert and keeps it on later updates', async () => {
    const { store } = make();
    const admins = store.collection('admins');
    await admins.updateOne({ email: 'a@x.com' }, { $set: { email: 'a@x.com', passwordHash: 'h1' }, $setOnInsert: { createdAt: 'first' } }, { upsert: true });
    await admins.updateOne({ email: 'a@x.com' }, { $set: { email: 'a@x.com', passwordHash: 'h2' }, $setOnInsert: { createdAt: 'second' } }, { upsert: true });
    expect(await admins.findOne({ email: 'a@x.com' })).toMatchObject({ passwordHash: 'h2', createdAt: 'first' });
    expect(await admins.countDocuments()).toBe(1);
  });

  it('takes the daily quota atomically through the rpc (0 = no limit)', async () => {
    const { store, fake } = make();
    expect(await store.consumeQuota('w1', '2026-12-10', 2)).toBe(true);
    expect(await store.consumeQuota('w1', '2026-12-10', 2)).toBe(true);
    expect(await store.consumeQuota('w1', '2026-12-10', 2)).toBe(false);
    for (let i = 0; i < 5; i++) expect(await store.consumeQuota('w2', '2026-12-10', 0)).toBe(true);
    expect(fake.tables.app_usage.find((r) => r.workspace_uuid === 'w2').leads).toBe(5);
  });

  it('says to run sql/004 when the tables are missing, and rejects unknown columns', async () => {
    const store = createPgStore({ url: 'https://x.app.example.test', key: 'sk', fetchImpl: async () => ({ ok: false, status: 404, headers: { get: () => null }, text: async () => '{"code":"PGRST205","message":"Could not find the table public.app_admins in the schema cache"}' }) });
    await expect(store.check()).rejects.toThrow(/sql\/004_app_tables\.sql/);
    const { store: s2 } = make();
    await expect(s2.collection('jobs').insertOne({ id: 'j', workspaceUuid: 'w', nope: 1 })).rejects.toThrow(/nope/);
  });
});
