// Find businesses jobs: places outside the searched country are left out (and counted), new leads come from the
// business engine and take from the daily quota; re-enrich runs the engine again on saved leads in place, flags
// leads outside the country, never takes from the quota, and only workspace admins can start it.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { createFakePostgrest } from '../helpers/fakePostgrest.js';

const PY = { countryCode: 'PY', lat: -25.2637, lng: -57.5759, displayName: 'Asunción, Paraguay' };
const PLACES = [
  { name: 'Plomería Asunción', address: 'Av. Mcal. López 1234, Asunción, Paraguay', phone: '0981 444 555', website: null, lat: -25.28, lng: -57.6 },
  { name: 'El Plomero Latino Inc.', address: '123 W Kaley St, Orlando, FL 32806', phone: '(407) 555-0101', website: null },
  { name: 'Plomero en Phoenix', address: '4500 W Union Hills Dr, Phoenix, AZ 85027', phone: null, website: null },
  { name: 'Budget Plumbing & Heating', address: '100 Main St, Colorado Springs, CO 81211', website: null },
  { name: 'Plomeros Plumbing', address: '12000 SW 88th St, Miami, FL 33173', website: null },
  { name: 'Servicios Villa Morra', address: 'Calle Palma 100, Asunción', phone: '+595 21 555 123', website: null },
];

vi.mock('../../src/sources/geo.js', () => ({ geocode: vi.fn(async () => PY) }));
vi.mock('../../src/sources/osm.js', () => ({ searchOsm: vi.fn(async () => PLACES.map((p) => ({ ...p }))) }));
vi.mock('../../src/sources/googleMaps.js', () => ({ scrapeGoogleMaps: vi.fn(async () => {}) }));
vi.mock('../../src/sources/places.js', () => ({ searchPlacesApi: vi.fn(async () => {}) }));
const engineCalls = [];
const gate = { hold: null }; // a promise the stand-in engine waits on (keeps a re-enrich running in a test)
vi.mock('../../src/business/engine.js', async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    // A stand-in engine: names an owner, finds a published business email; never guesses an owner email.
    runBusinessEngine: vi.fn(async (lead, opts) => {
      if (gate.hold) await gate.hold;
      engineCalls.push({ business: lead.business, country: opts.country });
      const rec = real.searchLeadToRecord(lead, opts);
      rec.decisionMaker = { name: 'Ana Ortiz', title: 'Propietaria', confirmed: true, basis: 'two sources', sources: [{ source: 'website', url: 'https://x.com.py/nosotros' }] };
      rec.people = [{ name: 'Ana Ortiz', title: 'Propietaria', sources: [{ source: 'website', url: 'https://x.com.py/nosotros' }] }];
      rec.contacts.business.emails.push({ value: 'info@x.com.py', source: 'website', url: 'https://x.com.py/', status: 'unknown' });
      rec.contacts.business.whatsapp.push({ value: '+595981444555', e164: '+595981444555', source: 'website', url: 'https://x.com.py/' });
      return { record: rec, lead: real.recordToSearchLead(lead, rec) };
    }),
  };
});

const { config } = await import('../../src/config.js');
const { connect, disconnect, col, usageRepo, leadsRepo, jobsRepo } = await import('../../src/db.js');
const { createApp, seedAdmin } = await import('../../src/app.js');

let app;
const ADMIN = { email: 'admin@example.com', password: 'admin-pass-123' };
const auth = (t) => ({ authorization: `Bearer ${t}` });

beforeAll(async () => {
  const fakeDb = createFakePostgrest('app.example.test');
  Object.assign(config, { jwtSecret: 'test-secret', encryptionKey: 'a'.repeat(64), adminEmail: ADMIN.email, adminPassword: ADMIN.password, defaultDailyQuota: 100, enrichConcurrency: 2 });
  await connect({ url: 'https://x.app.example.test', key: 'sk_test', fetchImpl: fakeDb.fetchImpl });
  await seedAdmin();
  app = createApp();
}, 120000);
afterAll(async () => { await disconnect(); });

async function until(fn, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 50));
  }
}

let ws; let owner; let member; let jobId;

describe('a Paraguay search', () => {
  it('leaves out places outside Paraguay, counts them, and saves engine leads against the quota', async () => {
    const admin = (await request(app).post('/api/auth/login').send({ kind: 'admin', ...ADMIN })).body.token;
    ws = (await request(app).post('/api/admin/workspaces').set(auth(admin)).send({ name: 'Plomeros PY', dailyQuota: 50 })).body;
    owner = (await request(app).post('/api/auth/login').send(ws.credentials)).body.token;
    const add = await request(app).post(`/api/workspaces/${ws.uuid}/users`).set(auth(owner)).send({ email: 'member@team.co' });
    member = (await request(app).post('/api/auth/login').send({ email: 'member@team.co', password: add.body.password })).body.token;

    const r = await request(app).post(`/api/workspaces/${ws.uuid}/jobs`).set(auth(owner))
      .send({ category: 'plomero', location: 'Asunción, Paraguay', target: 10, options: { sources: ['osm'] } });
    expect(r.status).toBe(201);
    jobId = r.body.id;
    const job = await until(async () => { const j = await jobsRepo.get(ws.uuid, jobId); return ['completed', 'failed'].includes(j.status) && j; });
    expect(job.status).toBe('completed');
    expect(job.stats).toMatchObject({ discovered: 6, outsideCountry: 4, qualified: 2, withDecisionMaker: 2, withOwnerConfirmed: 2, withWhatsApp: 2 });
    expect(job.stats.skipped).toBeGreaterThanOrEqual(4);
    // Only the Paraguay places reached the engine, with the job country.
    expect(engineCalls.map((c) => c.business).sort()).toEqual(['Plomería Asunción', 'Servicios Villa Morra']);
    expect(engineCalls.every((c) => c.country === 'PY')).toBe(true);
    expect(await usageRepo.today(ws.uuid)).toBe(2);

    const detail = await request(app).get(`/api/workspaces/${ws.uuid}/jobs/${jobId}`).set(auth(owner));
    const logs = detail.body.logs.map((l) => l.msg);
    expect(logs).toContain('left out 4 places outside PY');
    expect(logs.some((m) => /^left out El Plomero Latino Inc\.: outside PY \(in US/.test(m))).toBe(true);

    // The list has no research trail; one lead has it.
    const leads = (await request(app).get(`/api/workspaces/${ws.uuid}/jobs/${jobId}/leads`).set(auth(owner))).body;
    expect(leads).toHaveLength(2);
    expect(leads[0].engine.trace).toBeUndefined();
    expect(leads[0].decisionMaker).toMatchObject({ name: 'Ana Ortiz', confirmed: true, email: null });
    const one = (await request(app).get(`/api/workspaces/${ws.uuid}/jobs/${jobId}/leads/${leads[0].id}`).set(auth(owner))).body;
    expect(Array.isArray(one.engine.trace)).toBe(true);
    expect((await request(app).get(`/api/workspaces/${ws.uuid}/jobs/${jobId}/leads/999999`).set(auth(owner))).status).toBe(404);
  });
});

describe('re-enrich a finished search', () => {
  it('only workspace admins can start it', async () => {
    expect((await request(app).post(`/api/workspaces/${ws.uuid}/jobs/${jobId}/reenrich`).set(auth(member))).status).toBe(403);
    expect((await request(app).post(`/api/workspaces/${ws.uuid}/jobs/reenrich`).set(auth(member)).send({ jobIds: [jobId] })).status).toBe(403);
    expect((await request(app).post(`/api/workspaces/${ws.uuid}/jobs/reenrich`).set(auth(owner)).send({})).status).toBe(400);
    expect((await request(app).post(`/api/workspaces/${ws.uuid}/jobs/nope/reenrich`).set(auth(owner))).status).toBe(404);
  });

  it('updates the saved leads in place, drops guessed owner emails, flags leads outside the country, and uses no quota', async () => {
    // An old-style lead saved before the country filter: a US plumber with a guessed owner email.
    await leadsRepo.insert(ws.uuid, jobId, {
      business: 'Plomeros Plumbing', address: '12000 SW 88th St, Miami, FL 33173', source: 'openstreetmap', website: null,
      phone: '(305) 555-0101', phones: [{ e164: '+13055550101', display: '(305) 555-0101', source: 'listing' }], whatsapp: [], socials: {},
      emails: [{ email: 'avenida.santa@plomeros.com', source: 'pattern', type: 'personal' }],
      decisionMaker: { name: 'Avenida Santa Teresa', title: 'principal', email: 'avenida.santa@plomeros.com', emailStatus: 'unverified', emailSource: 'pattern-guess' },
    });
    const before = await leadsRepo.byJob(ws.uuid, jobId);
    const usageBefore = await usageRepo.today(ws.uuid);
    engineCalls.length = 0;

    let release;
    gate.hold = new Promise((res) => { release = res; });
    const r = await request(app).post(`/api/workspaces/${ws.uuid}/jobs/reenrich`).set(auth(owner)).send({ jobIds: [jobId, 'missing'] });
    expect(r.status).toBe(202);
    expect(r.body.queued).toEqual([jobId]);
    expect(r.body.errors).toEqual([{ id: 'missing', error: 'Search not found' }]);
    // A second request while it is queued or running is refused; the page sees it as running.
    const again = await request(app).post(`/api/workspaces/${ws.uuid}/jobs/${jobId}/reenrich`).set(auth(owner));
    expect(again.status).toBe(409);
    const shown = await request(app).get(`/api/workspaces/${ws.uuid}/jobs/${jobId}`).set(auth(owner));
    expect(['queued', 'running']).toContain(shown.body.stats.reenrich.status);
    gate.hold = null;
    release();

    const job = await until(async () => { const j = await jobsRepo.get(ws.uuid, jobId); return ['completed', 'failed', 'cancelled'].includes(j.stats?.reenrich?.status) && j; });
    expect(job.status).toBe('completed'); // the search itself is unchanged
    expect(job.stats.reenrich).toMatchObject({ status: 'completed', total: 3, done: 3, failed: 0, country: 'PY', outsideCountry: 1, guessedEmailsDropped: 1, owners: 3 });
    expect(engineCalls).toHaveLength(3);
    expect(await usageRepo.today(ws.uuid)).toBe(usageBefore);
    expect(job.stats.qualified).toBe(2); // re-enrich makes no new leads

    const after = await leadsRepo.byJob(ws.uuid, jobId);
    expect(after.map((l) => l.id)).toEqual(before.map((l) => l.id)); // same rows, updated in place
    const us = after.find((l) => l.business === 'Plomeros Plumbing');
    expect(us.outsideCountry).toBe(true);
    expect(us.notes.some((n) => /^outside the searched country \(PY\): in US/.test(n))).toBe(true);
    expect(us.decisionMaker).toMatchObject({ name: 'Ana Ortiz', email: null });
    expect(JSON.stringify(us)).not.toContain('avenida.santa@');
    expect(us.reenrich).toMatchObject({ ownerBefore: 'replaced', guessedEmailDropped: true });
    expect(after.filter((l) => l.business !== 'Plomeros Plumbing').every((l) => !l.outsideCountry)).toBe(true);
  });

  it('a running re-enrich can be stopped', async () => {
    let release;
    gate.hold = new Promise((res) => { release = res; });
    expect((await request(app).post(`/api/workspaces/${ws.uuid}/jobs/${jobId}/reenrich`).set(auth(owner))).status).toBe(202);
    await until(async () => (await jobsRepo.get(ws.uuid, jobId)).stats?.reenrich?.status === 'running');
    expect((await request(app).post(`/api/workspaces/${ws.uuid}/jobs/${jobId}/cancel`).set(auth(owner))).body.ok).toBe(true);
    gate.hold = null;
    release();
    const job = await until(async () => { const j = await jobsRepo.get(ws.uuid, jobId); return !['queued', 'running'].includes(j.stats?.reenrich?.status) && j; });
    expect(job.stats.reenrich.status).toBe('cancelled');
    expect(job.stats.reenrich.done).toBeLessThan(3);
    expect(job.status).toBe('completed');
  });

  it('a search still running cannot be re-enriched', async () => {
    await col('jobs').insertOne({ id: 'running-1', workspaceUuid: ws.uuid, type: 'search', category: 'x', location: 'y', target: 5, status: 'running', createdAt: new Date().toISOString(), stats: {}, options: {} });
    const r = await request(app).post(`/api/workspaces/${ws.uuid}/jobs/running-1/reenrich`).set(auth(owner));
    expect(r.status).toBe(409);
  });
});
