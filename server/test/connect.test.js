import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { createFakePostgrest } from './helpers/fakePostgrest.js';
import { config } from '../src/config.js';
import { connect } from '../src/db.js';
import { createApp, seedAdmin } from '../src/app.js';
import { blockedRequest, assertNotLocalSafe, localSafe } from '../src/localSafe.js';
import { cleanKeyInput, inboxAllowed, domainAllowed, listAllowed, rateCheck, _resetKeys } from '../src/connect/keys.js';
import { paidRaiseProblem, scheduleRaiseProblem } from '../src/connect/guards.js';
import { judge, setDnsResolver } from '../src/connect/dns.js';
import { eligibility, todayLimit, inWindow, onDnc, cleanInbox, cleanSafety, INBOX_DEFAULTS, SAFETY_DEFAULTS, setMaster, saveCreds, saveSending } from '../src/connect/sending/settings.js';
import { renderEmail } from '../src/connect/sending/render.js';
import { cleanCampaign } from '../src/connect/sending/store.js';
import { diffSnapshots } from '../src/connect/bus.js';
import { setConnectDb } from '../src/connect/db.js';
import { tickWorkspace, sendingTick, _resetTick } from '../src/connect/sending/tick.js';
import { clearInstantlyCache } from '../src/instantly/routes.js';
import { recentAudit } from '../src/connect/audit.js';

// ---------- pure parts ----------

describe('LOCAL_SAFE guard', () => {
  it('blocks paid APIs and Instantly writes, lets reads through', () => {
    expect(blockedRequest('https://api.anthropic.com/v1/messages', 'POST')).toMatch(/paid API/);
    expect(blockedRequest('https://api.dataforseo.com/v3/x', 'POST')).toMatch(/paid API/);
    expect(blockedRequest('https://api.millionverifier.com/api/v3/?x=1')).toMatch(/paid API/);
    expect(blockedRequest('https://api.instantly.ai/api/v2/accounts', 'GET')).toBeNull();
    expect(blockedRequest('https://api.instantly.ai/api/v2/accounts/warmup-analytics', 'POST')).toBeNull();
    expect(blockedRequest('https://api.instantly.ai/api/v2/accounts/warmup/enable', 'POST')).toMatch(/Instantly write/);
    expect(blockedRequest('https://api.instantly.ai/api/v2/accounts/a@b.com', 'PATCH')).toMatch(/Instantly write/);
    expect(blockedRequest('https://api.instantly.ai/api/v2/campaigns/x/activate', 'POST')).toMatch(/Instantly write/);
    expect(blockedRequest('https://aa.db.airosofts.com/rest/v1/lender_leads')).toBeNull();
  });
  it('throws a local_safe error only when LOCAL_SAFE=1', () => {
    expect(() => assertNotLocalSafe('x', {})).not.toThrow();
    expect(() => assertNotLocalSafe('sending email', { LOCAL_SAFE: '1' })).toThrow(/LOCAL_SAFE/);
    expect(localSafe({ LOCAL_SAFE: '1' })).toBe(true);
  });
  it('blocks runs, the schedule and sending at the source', async () => {
    process.env.LOCAL_SAFE = '1';
    try {
      const jobs = await import('../src/jobs.js');
      await expect(jobs.createLenderJob({ workspaceUuid: 'w', input: { name: 'x', states: [] } })).rejects.toMatchObject({ code: 'local_safe' });
      await expect(jobs.createJob({ workspaceUuid: 'w', category: 'a', location: 'b' })).rejects.toMatchObject({ code: 'local_safe' });
      const sched = await import('../src/lender/schedule/index.js');
      await expect(sched.runNow('w')).rejects.toMatchObject({ code: 'local_safe' });
      await expect(sched.saveSchedule('w', {})).rejects.toMatchObject({ code: 'local_safe' });
      expect(sched.startScheduler()).toBe(false);
      const paid = await import('../src/paid/index.js');
      expect((await paid.allowSpend('dataforseo')).ok).toBe(false);
      await expect(paid.savePaidSettings('claude', {})).rejects.toMatchObject({ code: 'local_safe' });
      const mailer = await import('../src/mailer/index.js');
      await expect(mailer.sendMail({ type: 'smtp' }, { to: 'a@b.com' })).rejects.toMatchObject({ code: 'local_safe' });
      expect(await sendingTick({ workspaces: async () => ['w'] })).toBe('skipped');
    } finally { delete process.env.LOCAL_SAFE; }
  });
});

describe('API keys: input and scopes', () => {
  it('validates the form and limits workspaces to what the person may grant', () => {
    const { value, errors } = cleanKeyInput({ name: 'Casa-Libre admin', consumer: 'Casa-Libre admin', scopes: { workspaces: ['w1'], domains: 'casalibreinmuebles.com, holacasalibre.com' }, permissions: { inboxes: true, send: false, rules: 1 } }, { workspaces: ['w1'] });
    expect(errors).toEqual([]);
    expect(value.scopes).toMatchObject({ workspaces: ['w1'], domains: ['casalibreinmuebles.com', 'holacasalibre.com'], inboxes: [], lists: ['*'] });
    expect(value.permissions).toEqual({ read: true, inboxes: true, rules: true, campaigns: false, leads: false, send: false });
    expect(cleanKeyInput({ name: 'x', scopes: { workspaces: ['other'] } }, { workspaces: ['w1'] }).errors.join()).toMatch(/own workspace/);
    expect(cleanKeyInput({ name: '', scopes: { workspaces: [] } }, { workspaces: [] }).errors).toHaveLength(2);
    expect(cleanKeyInput({ name: 'x', scopes: { workspaces: ['w1'], domains: ['not a domain'] } }, { workspaces: ['w1'] }).errors.join()).toMatch(/Not a domain/);
  });
  it('checks inbox, domain and list scopes', () => {
    const k = { scopes: { workspaces: ['w'], domains: ['holacasalibre.com'], inboxes: ['diego@casalibreinmuebles.com'], lists: ['run-a'] } };
    expect(inboxAllowed(k, 'gabriela@holacasalibre.com')).toBe(true);
    expect(inboxAllowed(k, 'DIEGO@casalibreinmuebles.com')).toBe(true);
    expect(inboxAllowed(k, 'camila@casalibreinmuebles.com')).toBe(false);
    expect(inboxAllowed(k, 'ryan@moreborrowers.com')).toBe(false);
    expect(domainAllowed(k, 'casalibreinmuebles.com')).toBe(true);
    expect(domainAllowed(k, 'moreborrowers.com')).toBe(false);
    expect(listAllowed(k, 'run-a')).toBe(true);
    expect(listAllowed(k, 'run-b')).toBe(false);
  });
  it('rate-limits per key per minute', () => {
    const k = { id: 'rl1', rateLimitPerMinute: 3 };
    const t = 1_000_000;
    expect([rateCheck(k, t), rateCheck(k, t + 1), rateCheck(k, t + 2)]).toEqual([0, 0, 0]);
    expect(rateCheck(k, t + 3)).toBeGreaterThan(0);
    expect(rateCheck(k, t + 61000)).toBe(0);
  });
});

describe('budget guard', () => {
  const cur = { enabled: true, dailyLimit: 3, monthlyLimit: 40 };
  it('always allows lowering', () => {
    expect(paidRaiseProblem(cur, { dailyLimit: 2, monthlyLimit: 30 })).toBeNull();
    expect(paidRaiseProblem(cur, { enabled: false })).toBeNull();
  });
  it('refuses raising, removing a limit or turning a provider on without a ceiling', () => {
    expect(paidRaiseProblem(cur, { dailyLimit: 4 })).toMatch(/only be raised by the owner/);
    expect(paidRaiseProblem(cur, { monthlyLimit: null })).toMatch(/Removing/);
    expect(paidRaiseProblem({ ...cur, enabled: false }, { enabled: true })).toMatch(/Turning/);
  });
  it('allows raising up to the owner ceiling only', () => {
    expect(paidRaiseProblem(cur, { dailyLimit: 4 }, { dailyLimit: 5 })).toBeNull();
    expect(paidRaiseProblem(cur, { dailyLimit: 6 }, { dailyLimit: 5 })).toMatch(/at most 5/);
  });
  it('treats the schedule spend limits as budgets too', () => {
    expect(scheduleRaiseProblem({ maxSpendUsd: 4, maxEmailChecks: 500 }, { maxSpendUsd: 3 })).toBeNull();
    expect(scheduleRaiseProblem({ maxSpendUsd: 4 }, { maxSpendUsd: 5 })).toMatch(/owner/);
    expect(scheduleRaiseProblem({ maxEmailChecks: 500 }, { maxEmailChecks: 600 }, { maxEmailChecks: 600 })).toBeNull();
  });
});

describe('DNS checks', () => {
  it('judges SPF, DKIM, DMARC and MX', () => {
    const good = judge({ mx: [{ priority: 1, exchange: 'smtp.google.com' }], rootTxt: ['v=spf1 include:_spf.google.com ~all'], dmarcTxt: ['v=DMARC1; p=none; rua=mailto:x@y.com'], dkim: { selector: 'google' } });
    expect([good.mx.ok, good.spf.ok, good.dkim.ok, good.dmarc.ok]).toEqual([true, true, true, true]);
    const bad = judge({ mx: [], rootTxt: ['v=spf1 include:spf.efwd.registrar-servers.com ~all'], dmarcTxt: [], dkim: null });
    expect(bad.spf).toMatchObject({ ok: false, note: expect.stringMatching(/Google Workspace/) });
    expect([bad.mx.ok, bad.dkim.ok, bad.dmarc.ok]).toEqual([false, false, false]);
    expect(judge({ rootTxt: ['v=spf1 a ~all', 'v=spf1 mx ~all'] }).spf.note).toMatch(/More than one/);
  });
});

describe('sending rules', () => {
  const okDns = { checks: { spf: { ok: true }, dkim: { ok: true }, dmarc: { ok: true } } };
  const healthy = { status: { code: 1, label: 'Active' }, warmup: { score: 100 } };
  it('blocks an inbox until everything is in place', () => {
    const none = eligibility({});
    expect(none).toMatchObject({ connected: false, status: 'Not connected', canSend: false });
    expect(none.blockers.join(' ')).toMatch(/master switch/);
    const ok = eligibility({ creds: { type: 'smtp' }, account: healthy, dns: okDns, master: true });
    expect(ok).toMatchObject({ connected: true, canSend: true, blockers: [] });
    expect(eligibility({ creds: { type: 'smtp' }, account: { ...healthy, warmup: { score: 85 } }, dns: okDns, master: true }).blockers.join()).toMatch(/below 90/);
    expect(eligibility({ creds: { type: 'smtp' }, account: healthy, dns: { checks: { ...okDns.checks, dmarc: { ok: false, note: 'No DMARC record' } } }, master: true }).blockers.join()).toMatch(/DMARC/);
    expect(eligibility({ creds: { type: 'smtp' }, account: healthy, dns: okDns, master: true, stats: { sent7: 100, bounced7: 5 } }).blockers.join()).toMatch(/bounces/);
  });
  it('ramps up per day and never passes the daily maximum', () => {
    const s = { ...INBOX_DEFAULTS, dailyMax: 20, rampStart: 5, rampStep: 5, rampMax: 30 };
    expect(todayLimit(s, null, '2027-01-01')).toBe(5);
    expect(todayLimit(s, '2027-01-01', '2027-01-03')).toBe(15);
    expect(todayLimit(s, '2027-01-01', '2027-01-20')).toBe(20);
  });
  it('sends only on the inbox days and hours in its time zone', () => {
    const s = { ...INBOX_DEFAULTS, timezone: 'America/New_York', days: ['mon'], hoursFrom: '09:00', hoursTo: '17:00' };
    expect(inWindow(s, new Date('2027-01-04T15:00:00Z'))).toBe(true); // Monday 10:00 New York
    expect(inWindow(s, new Date('2027-01-04T23:00:00Z'))).toBe(false); // 18:00
    expect(inWindow(s, new Date('2027-01-05T15:00:00Z'))).toBe(false); // Tuesday
  });
  it('validates inbox and safety settings; DNS stays required', () => {
    expect(cleanInbox({ dailyMax: 0 }).errors.join()).toMatch(/Daily maximum/);
    expect(cleanInbox({ hoursFrom: '18:00', hoursTo: '09:00' }).errors.join()).toMatch(/before the end/);
    expect(cleanInbox({ minGapSec: 600, maxGapSec: 300 }).errors.join()).toMatch(/minimum gap/);
    expect(cleanSafety({ requireDns: false, minHealth: 80 }).value.requireDns).toBe(true);
    expect(cleanSafety({ minHealth: 80 }).errors.join()).toMatch(/90 and 100/);
    expect(SAFETY_DEFAULTS.oneCampaignPerPerson).toBe(true);
  });
  it('matches the do-not-contact list by address or domain', () => {
    const list = [{ value: 'a@x.com', type: 'email' }, { value: 'blocked.com', type: 'domain' }];
    expect(onDnc(list, 'A@x.com')).toBe(true);
    expect(onDnc(list, 'b@blocked.com')).toBe(true);
    expect(onDnc(list, 'b@x.com')).toBe(false);
  });
  it('renders merge fields and the signature, and never adds an unsubscribe line', () => {
    const m = renderEmail({ subject: 'Hola {{first_name}}', body: 'Hi {{name}} at {{company}} in {{city}}.\n\nSee https://casa-libre.com.py' }, { name: 'Ana Perez', company: 'Inmo', city: 'Asuncion' }, { signature: 'Diego', trackOpens: true, trackClicks: true }, { base: 'https://lg.example', id: '00000000-0000-0000-0000-000000000001' });
    expect(m.subject).toBe('Hola Ana');
    expect(m.text).toBe('Hi Ana Perez at Inmo in Asuncion.\n\nSee https://casa-libre.com.py\n\nDiego');
    expect(m.html).toContain('https://lg.example/t/o/00000000-0000-0000-0000-000000000001.gif');
    expect(m.html).toContain('https://lg.example/t/c/');
    expect(`${m.text} ${m.html}`).not.toMatch(/unsubscribe|opt[- ]?out|darse de baja/i);
    expect(renderEmail({ subject: 's', body: 'b' }, {}, {}).html).not.toMatch(/<img/);
  });
});

describe('Casa-Libre email design', () => {
  const body = 'Hola {{company}},\n\nMostrá tu empresa en Casa-Libre.\n\nCasa-Libre es el marketplace de Paraguay.\n\nCon un anuncio:\n- Apareces en tu zona\n- Te escriben a WhatsApp\n\nRespondé SÍ.\n\nSaludos,\nGabriela Gómez';
  const step = { subject: 'Tu empresa', body, design: 'casa-libre', button: { word: 'SÍ', fill: 'Nombre de la empresa:' } };
  it('renders the logo, the black box with checked items, the reply button to the sending inbox and the sign-off', () => {
    const m = renderEmail(step, { company: 'CLIN' }, { trackOpens: true, trackClicks: true }, { base: 'https://track.x.com', id: 'abc' }, { from: 'gabriela@x.com' });
    expect(m.html).toContain('casa-libre<span');
    expect(m.html).toContain('Hola CLIN,');
    expect(m.html).toContain('background:#111');
    expect(m.html).toContain('Apareces en tu zona');
    expect(m.html).not.toContain('- Apareces');
    expect(m.html).toContain('mailto:gabriela@x.com?subject=S%C3%8D%20-%20Tu%20empresa');
    expect(m.html).toContain('Responder SÍ');
    expect(m.html).toContain('Saludos,<br>Gabriela Gómez');
    expect(m.html).toContain('https://track.x.com/t/c/abc?u=');
    expect(m.html).not.toMatch(/href="mailto:[^"]*track\.x\.com/);
    expect(m.html).toContain('https://track.x.com/t/o/abc.gif');
    expect(m.text).toContain('- Apareces en tu zona');
    expect(m.html).not.toMatch(/unsubscribe|\bbaja\b|darse de baja/i);
  });
  it('without tracking the links go straight to the site, and without a sending inbox there is no button', () => {
    const m = renderEmail(step, {}, {}, {});
    expect(m.html).toContain('href="https://casa-libre.com.py/?utm_source=email');
    expect(m.html).not.toContain('mailto:');
    expect(m.html).not.toContain('<img');
  });
  it('campaign steps keep the design and button; other steps stay plain', () => {
    const { value } = cleanCampaign({ name: 'c', inboxes: ['a@x.com'], steps: [step, { subject: 's', body: 'b', delayDays: 2 }] });
    expect(value.steps[0]).toMatchObject({ design: 'casa-libre', button: { word: 'SÍ', fill: 'Nombre de la empresa:' } });
    expect(value.steps[1].design).toBeUndefined();
    expect(renderEmail(value.steps[1], {}, {}).html).toContain('font-family:Arial');
  });
});

describe('real-time diff', () => {
  it('turns snapshot changes into events', () => {
    const prev = { leads: { ids: ['a'], rows: [], newest: '2026-12-19' }, schedule: { runningId: 'd1', progress: 'x' }, inboxes: { 'a@x.com': 'Active|Warming up|90' }, unread: 1 };
    const next = { leads: { ids: ['a', 'b'], rows: [{ id: 'b', company: 'B', first_seen: '2026-12-20', run_name: 'r' }], newest: '2026-12-20' }, schedule: { runningId: null, lastStatus: 'done', lastGood: 40 }, inboxes: { 'a@x.com': 'Active|Warming up|95' }, unread: 3 };
    const types = diffSnapshots(prev, next).map(([t]) => t);
    expect(types).toEqual(['lead.new', 'run.finished', 'inbox.changed', 'reply.new']);
    expect(diffSnapshots(null, next)).toEqual([]);
  });
});

// ---------- API with a fake DB and a fake Instantly ----------

const ADMIN = { email: 'admin@example.com', password: 'admin-pass-123' };
const realFetch = globalThis.fetch;
let app; let fake; let wsA; let wsB; let ownerA; let adminToken; let apiKey;
const instantlyCalls = [];
const accounts = [
  { email: 'diego@casalibreinmuebles.com', status: 1, warmup_status: 1, provider_code: 2, stat_warmup_score: 95, warmup: { limit: 10, increment: '1', reply_rate: 0.3 } },
  { email: 'gabriela@holacasalibre.com', status: 1, warmup_status: 1, provider_code: 2, stat_warmup_score: 100, warmup: { limit: 10, increment: '1', reply_rate: 0.3 } },
  { email: 'ryan@moreborrowers.com', status: 1, warmup_status: 1, provider_code: 2, stat_warmup_score: 100 },
];
const mail = [
  { id: 'm1', thread_id: 't1', eaccount: 'gabriela@holacasalibre.com', ue_type: 2, from_address_email: 'lead@acme.com', subject: 'Re: hi', timestamp_email: '2026-12-19T10:00:00Z', body: { text: 'yes' } },
  { id: 'm2', thread_id: 't2', eaccount: 'ryan@moreborrowers.com', ue_type: 2, from_address_email: 'x@y.com', subject: 'Lender thing', timestamp_email: '2026-12-19T10:00:00Z', body: { text: 'no' } },
];
function fakeFetch(url, init = {}) {
  const u = new URL(typeof url === 'string' ? url : url.url);
  if (u.hostname.endsWith('app.example.test')) return fake.fetchImpl(String(url), init);
  if (u.hostname !== 'api.instantly.ai') return realFetch(url, init);
  const method = init.method || 'GET'; const path = u.pathname.replace('/api/v2', '');
  instantlyCalls.push({ method, path });
  const json = (v, status = 200) => Promise.resolve(new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } }));
  if (method === 'GET' && path === '/accounts') return json({ items: accounts, next_starting_after: null });
  if (path === '/accounts/warmup-analytics') return json({ email_date_data: {}, aggregate_data: {} });
  if (method === 'GET' && path === '/emails') {
    let items = mail;
    const ea = u.searchParams.get('eaccount');
    if (ea) items = items.filter((e) => ea.split(',').includes(e.eaccount));
    if (u.searchParams.get('thread_id')) items = items.filter((e) => e.thread_id === u.searchParams.get('thread_id'));
    return json({ items, next_starting_after: null });
  }
  if (path === '/emails/unread/count') return json({ count: 2 });
  if (path === '/accounts/warmup/enable' || path === '/accounts/warmup/disable') return json({ id: 'job1' });
  if (/\/(pause|resume)$/.test(path)) return json({ ok: true });
  return json({ message: 'not found' }, 404);
}
const dnsGood = { txt: async (n) => (n.startsWith('_dmarc.') ? [['v=DMARC1; p=none']] : n.includes('_domainkey') ? (n.startsWith('google.') ? [['v=DKIM1; k=rsa; p=abc']] : []) : [['v=spf1 include:_spf.google.com ~all']]), mx: async () => [{ priority: 1, exchange: 'smtp.google.com' }] };

const auth = (t) => ({ authorization: `Bearer ${t}` });
const api = (method, path, token = apiKey) => request(app)[method](`/api/connect/v1${path}`).set(auth(token));

beforeAll(async () => {
  Object.assign(config, { jwtSecret: 'test-secret', encryptionKey: 'b'.repeat(64), adminEmail: ADMIN.email, adminPassword: ADMIN.password, defaultDailyQuota: 100 });
  fake = createFakePostgrest('app.example.test');
  globalThis.fetch = fakeFetch;
  process.env.INSTANTLY_API_KEY = 'inst_test';
  process.env.LEADFINDER_DB_URL = 'https://x.app.example.test';
  process.env.LEADFINDER_DB_SECRET_KEY = 'sk_test';
  setDnsResolver(dnsGood);
  _resetKeys();
  await connect({ url: 'https://x.app.example.test', key: 'sk_test', fetchImpl: fake.fetchImpl });
  await seedAdmin();
  app = createApp();
  adminToken = (await request(app).post('/api/auth/login').send({ kind: 'admin', ...ADMIN })).body.token;
  const mk = async (name) => {
    const w = (await request(app).post('/api/admin/workspaces').set(auth(adminToken)).send({ name })).body;
    const login = (await request(app).post('/api/auth/login').send({ kind: 'user', ...w.credentials })).body;
    return { uuid: w.uuid, token: login.token };
  };
  wsA = await mk('Airosofts'); wsB = await mk('Other');
  ownerA = wsA.token;
  process.env.INSTANTLY_WORKSPACE_UUID = wsA.uuid;
  const now = new Date().toISOString();
  fake.tables.lender_leads = [
    { workspace_uuid: wsA.uuid, id: 'l1', company: 'Good Lender', domain: 'good.com', website: 'https://good.com', grade: 'strong', points: 40, owner_name: 'Ann', owner_email: 'ann@good.com', business_email: 'info@good.com', run_name: 'run-a', first_seen: now, updated_at: now, data: { secret: 1 } },
    { workspace_uuid: wsA.uuid, id: 'l2', company: 'Other Lender', domain: 'other.com', grade: 'weak', points: 5, run_name: 'run-b', first_seen: '2026-12-01', updated_at: '2026-12-01T00:00:00Z' },
    { workspace_uuid: wsB.uuid, id: 'l3', company: 'Not mine', run_name: 'run-a' },
  ];
  setConnectDb({ url: 'https://x.app.example.test', key: 'sk_test', fetchImpl: fake.fetchImpl });
});
afterAll(() => {
  globalThis.fetch = realFetch;
  for (const k of ['INSTANTLY_API_KEY', 'INSTANTLY_WORKSPACE_UUID', 'LEADFINDER_DB_URL', 'LEADFINDER_DB_SECRET_KEY']) delete process.env[k];
  setDnsResolver(null); setConnectDb(null);
});
beforeEach(() => { clearInstantlyCache(); });

describe('Connected apps: keys in Lead Gen', () => {
  it('owner creates a key (shown once, stored hashed), members can not', async () => {
    const body = { name: 'Casa-Libre admin', consumer: 'Casa-Libre admin', scopes: { workspaces: [wsA.uuid], domains: ['casalibreinmuebles.com', 'holacasalibre.com'] }, permissions: { inboxes: true, rules: true, campaigns: true, send: false } };
    const res = await request(app).post(`/api/workspaces/${wsA.uuid}/connect/keys`).set(auth(ownerA)).send(body);
    expect(res.status).toBe(201);
    expect(res.body.token).toMatch(/^lgk_[0-9a-f]{10}_/);
    expect(res.body.key.hash).toBeUndefined();
    apiKey = res.body.token;
    const stored = JSON.stringify(fake.tables.paid_api_settings || []) + JSON.stringify((await request(app).get(`/api/workspaces/${wsA.uuid}/connect/keys`).set(auth(ownerA))).body);
    expect(stored).not.toContain(apiKey.split('_')[2]);
    const other = await request(app).post(`/api/workspaces/${wsA.uuid}/connect/keys`).set(auth(ownerA)).send({ ...body, scopes: { workspaces: [wsB.uuid] } });
    expect(other.status).toBe(400);
  });

  it('GET /me shows scopes and permissions; bad keys get 401', async () => {
    const me = await api('get', '/me');
    expect(me.status).toBe(200);
    expect(me.body.permissions).toEqual({ read: true, inboxes: true, rules: true, campaigns: true, leads: false, send: false });
    expect(me.body.scopes.workspaces).toEqual([{ uuid: wsA.uuid, name: 'Airosofts' }]);
    expect(me.body.scopes.domains).toEqual(['casalibreinmuebles.com', 'holacasalibre.com']);
    expect((await api('get', '/me', 'lgk_0000000000_wrongwrongwrongwrongwrong')).status).toBe(401);
    expect((await request(app).get('/api/connect/v1/me')).body.code).toBe('unauthorized');
  });

  it('keeps other workspaces out of scope', async () => {
    expect((await api('get', `/workspaces/${wsB.uuid}/leads`)).body.code).toBe('out_of_scope');
    expect((await api('get', '/workspaces')).body.workspaces.map((w) => w.uuid)).toEqual([wsA.uuid]);
  });

  it('logs every call in the audit log', async () => {
    await api('get', '/me');
    await new Promise((r) => setTimeout(r, 20));
    const entries = recentAudit().filter((e) => e.path === '/api/connect/v1/me');
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.at(-1)).toMatchObject({ method: 'GET', status: 200, keyName: 'Casa-Libre admin' });
    const page = await request(app).get(`/api/workspaces/${wsA.uuid}/connect/audit`).set(auth(ownerA));
    expect(page.status).toBe(200);
    expect(page.body.entries.length).toBeGreaterThan(0);
  });
});

describe('Connected apps API v1', () => {
  it('lists only inboxes in the key\'s domains, with sending state "Not connected"', async () => {
    const res = await api('get', `/workspaces/${wsA.uuid}/inboxes`);
    expect(res.status).toBe(200);
    expect(res.body.accounts.map((a) => a.email).sort()).toEqual(['diego@casalibreinmuebles.com', 'gabriela@holacasalibre.com']);
    expect(res.body.sending['gabriela@holacasalibre.com']).toMatchObject({ connected: false, status: 'Not connected', canSend: false });
  });

  it('pauses / changes warm-up only for scoped inboxes, never creates Instantly campaigns', async () => {
    expect((await api('post', `/workspaces/${wsA.uuid}/inboxes/ryan@moreborrowers.com/pause`)).body.code).toBe('out_of_scope');
    const ok = await api('post', `/workspaces/${wsA.uuid}/inboxes/warmup`).send({ emails: ['diego@casalibreinmuebles.com'], on: true });
    expect(ok.body).toMatchObject({ ok: true, on: true });
    expect(instantlyCalls.some((c) => /campaign/.test(c.path) && c.method !== 'GET')).toBe(false);
  });

  it('checks the domains', async () => {
    const res = await api('get', `/workspaces/${wsA.uuid}/domains`);
    expect(res.body.domains.map((d) => d.domain)).toEqual(['casalibreinmuebles.com', 'holacasalibre.com']);
    expect(res.body.domains[0]).toMatchObject({ ok: true, checks: { dkim: { selector: 'google' } } });
    expect((await api('post', `/workspaces/${wsA.uuid}/domains/moreborrowers.com/recheck`)).body.code).toBe('out_of_scope');
  });

  it('pages leads with the A/B grade and updated_since', async () => {
    const all = await api('get', `/workspaces/${wsA.uuid}/leads?limit=1`);
    expect(all.body).toMatchObject({ configured: true, total: 2, limit: 1, next: 1 });
    expect(all.body.leads[0].data).toBeUndefined();
    const fresh = await api('get', `/workspaces/${wsA.uuid}/leads?updated_since=2026-12-10T00:00:00Z&refresh=1`);
    expect(fresh.body.leads.map((l) => l.id)).toEqual(['l1']);
    expect((await api('get', `/workspaces/${wsA.uuid}/leads/l3`)).status).toBe(404);
  });

  it('filters leads by sales status and lists the statuses', async () => {
    const res = await api('get', `/workspaces/${wsA.uuid}/leads?status=new&refresh=1`);
    expect(res.body.total).toBe(2);
    expect(res.body.statuses.map((s) => s.value)).toContain('interested');
    expect((await api('get', `/workspaces/${wsA.uuid}/leads?status=client`)).body.total).toBe(0);
  });

  it('works a lead (status + note) only with the "leads" permission, never on a LOCAL_SAFE copy', async () => {
    expect((await api('patch', `/workspaces/${wsA.uuid}/leads/l1`).send({ status: 'interested' })).body).toMatchObject({ code: 'forbidden', need: 'leads' });
    const made = await request(app).post(`/api/workspaces/${wsA.uuid}/connect/keys`).set(auth(ownerA))
      .send({ name: 'AiroLend', consumer: 'AiroLend', scopes: { workspaces: [wsA.uuid], domains: ['moreborrowers.com'], lists: ['run-a'] }, permissions: { leads: true } });
    expect(made.status).toBe(201);
    const k = made.body.token;
    expect((await api('get', '/me', k)).body.permissions).toMatchObject({ leads: true, send: false, campaigns: false });
    expect((await api('patch', `/workspaces/${wsA.uuid}/leads/l1`, k).send({ status: 'nope' })).status).toBe(400);
    expect((await api('patch', `/workspaces/${wsA.uuid}/leads/l1`, k).send({})).status).toBe(400);
    expect((await api('patch', `/workspaces/${wsA.uuid}/leads/l2`, k).send({ status: 'talked' })).status).toBe(404);
    expect((await api('patch', `/workspaces/${wsB.uuid}/leads/l3`, k).send({ status: 'talked' })).body.code).toBe('out_of_scope');
    process.env.LOCAL_SAFE = '1';
    try {
      const blocked = await api('patch', `/workspaces/${wsA.uuid}/leads/l1`, k).send({ status: 'interested' });
      expect(blocked.status).toBe(403);
      expect(blocked.body.code).toBe('local_safe');
    } finally { delete process.env.LOCAL_SAFE; }
    expect(fake.tables.lender_leads.find((l) => l.id === 'l1').sales_status).toBeUndefined();
    const ok = await api('patch', `/workspaces/${wsA.uuid}/leads/l1`, k).send({ status: 'interested', note: 'Call back Monday' });
    expect(ok.status).toBe(200);
    expect(ok.body.saved).toMatchObject({ id: 'l1', sales_status: 'interested', sales_note: 'Call back Monday', sales_updated_by: 'AiroLend: AiroLend' });
    const list = await api('get', `/workspaces/${wsA.uuid}/leads?status=interested`, k);
    expect(list.body.leads.map((l) => l.id)).toEqual(['l1']);
    expect(list.body.leads[0].sales_note).toBe('Call back Monday');
  });

  it('reads the mailbox of scoped inboxes only', async () => {
    const res = await api('get', `/workspaces/${wsA.uuid}/mailbox`);
    expect(res.body.emails.map((e) => e.id)).toEqual(['m1']);
    expect((await api('get', `/workspaces/${wsA.uuid}/mailbox/thread/t2`)).status).toBe(404);
    expect((await api('get', `/workspaces/${wsA.uuid}/mailbox/unread`)).body.count).toBe(2);
  });

  it('refuses budget raises without a ceiling, but allows lowering', async () => {
    const up = await api('put', `/workspaces/${wsA.uuid}/paid/dataforseo`).send({ dailyLimit: 999 });
    expect(up.status).toBe(403);
    expect(up.body.code).toBe('budget_raise');
    const down = await api('put', `/workspaces/${wsA.uuid}/paid/dataforseo`).send({ dailyLimit: 1 });
    expect(down.status).toBe(200);
    expect(down.body.settings).toMatchObject({ dailyLimit: 1, monthlyLimit: 60 }); // the other fields kept
    const rules = await api('get', `/workspaces/${wsA.uuid}/rules`);
    expect(rules.body.engine).toHaveProperty('required');
    expect(rules.body.paid.canEdit).toBe(true);
    expect((await api('put', `/workspaces/${wsA.uuid}/rules`).send({ schedule: { maxSpendUsd: 50 } })).body.code).toBe('budget_raise');
    expect((await api('put', `/workspaces/${wsA.uuid}/rules`).send({ engine: { minFitPoints: 20 } })).status).toBe(200);
  });

  it('never lets a key without "send" touch the master switch or test send', async () => {
    const m = await api('put', `/workspaces/${wsA.uuid}/sending/master`).send({ enabled: true });
    expect(m.status).toBe(403);
    expect(m.body).toMatchObject({ code: 'forbidden', need: 'send' });
    expect((await api('post', `/workspaces/${wsA.uuid}/sending/test`).send({ inbox: 'gabriela@holacasalibre.com', to: 'omar@airosofts.com' })).body.need).toBe('send');
    const s = await api('get', `/workspaces/${wsA.uuid}/sending`);
    expect(s.body.master.enabled).toBe(false);
    expect(s.body.safety.requireDns).toBe(true);
    const saved = await api('put', `/workspaces/${wsA.uuid}/sending`).send({ inboxes: { 'gabriela@holacasalibre.com': { dailyMax: 15, senderName: 'Gabriela' } } });
    expect(saved.body.inboxes['gabriela@holacasalibre.com'].settings).toMatchObject({ dailyMax: 15, senderName: 'Gabriela' });
    expect((await api('put', `/workspaces/${wsA.uuid}/sending`).send({ inboxes: { 'ryan@moreborrowers.com': { dailyMax: 5 } } })).status).toBe(400);
  });

  it('saves forwarding rules and the do-not-contact list within scope', async () => {
    const f = await api('put', `/workspaces/${wsA.uuid}/forwarding`).send({ rules: [{ match: { type: 'domain', value: 'holacasalibre.com' }, to: ['info@casa-libre.com'] }] });
    expect(f.status).toBe(200);
    expect(f.body.rules).toHaveLength(1);
    expect((await api('put', `/workspaces/${wsA.uuid}/forwarding`).send({ rules: [{ match: { type: 'domain', value: 'moreborrowers.com' }, to: ['a@b.com'] }] })).status).toBe(400);
    const d = await api('post', `/workspaces/${wsA.uuid}/dnc`).send({ add: ['blocked@acme.com', 'nope.com', 'not valid'] });
    expect(d.body).toMatchObject({ added: 2, total: 2 });
  });

  it('streams events over SSE', async () => {
    const res = await new Promise((resolve, reject) => {
      const srv = app.listen(0, async () => {
        const port = srv.address().port;
        const ctl = new AbortController();
        try {
          const r = await realFetch(`http://127.0.0.1:${port}/api/connect/v1/events?workspace=${wsA.uuid}`, { headers: auth(apiKey), signal: ctl.signal });
          const reader = r.body.getReader();
          let text = '';
          const { emit } = await import('../src/connect/bus.js');
          setTimeout(() => { emit(wsA.uuid, 'settings.changed', { what: 'x' }); emit(wsA.uuid, 'inbox.changed', { email: 'ryan@moreborrowers.com' }); emit(wsA.uuid, 'lead.new', { id: 'z' }); }, 50);
          while (!/event: lead\.new/.test(text)) text += new TextDecoder().decode((await reader.read()).value);
          ctl.abort(); srv.close();
          resolve({ type: r.headers.get('content-type'), text });
        } catch (e) { srv.close(); reject(e); }
      });
    });
    expect(res.type).toMatch(/text\/event-stream/);
    expect(res.text).toMatch(/event: hello/);
    expect(res.text).toMatch(/event: settings\.changed/);
    expect(res.text).not.toMatch(/moreborrowers/); // out-of-scope inbox event filtered
  });
});

describe('campaigns and the sender', () => {
  it('answers "Needs database setup (sql/011)" while the tables are missing', async () => {
    setConnectDb({ url: 'https://x.app.example.test', key: 'sk_test', fetchImpl: createFakePostgrest('app.example.test', { without: ['connect_campaigns', 'connect_recipients', 'connect_send_log', 'connect_audit_log'] }).fetchImpl });
    const res = await api('get', `/workspaces/${wsA.uuid}/campaigns`);
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'needs_db_setup', error: expect.stringMatching(/sql\/011_connect_and_sending\.sql/) });
    const ov = await api('get', `/workspaces/${wsA.uuid}/overview`);
    expect(ov.body.campaigns).toEqual({ needsDbSetup: true });
    setConnectDb({ url: 'https://x.app.example.test', key: 'sk_test', fetchImpl: fake.fetchImpl });
  });

  let campaignId;
  it('creates a campaign, adds an audience (DNC and invalid skipped), starts it without sending', async () => {
    const c = await api('post', `/workspaces/${wsA.uuid}/campaigns`).send({ name: 'Agencies PY', inboxes: ['gabriela@holacasalibre.com'], steps: [{ subject: 'Hola {{first_name}}', body: 'Hi {{name}} from {{company}}' }, { subject: '', body: 'Following up', delayDays: 3 }] });
    expect(c.status).toBe(201);
    campaignId = c.body.id;
    expect((await api('post', `/workspaces/${wsA.uuid}/campaigns`).send({ name: 'x', inboxes: ['ryan@moreborrowers.com'], steps: [{ subject: 's', body: 'b' }] })).status).toBe(400);
    const a = await api('post', `/workspaces/${wsA.uuid}/campaigns/${campaignId}/audience`).send({ recipients: [
      { email: 'ana@inmo.com.py', name: 'Ana Perez', company: 'Inmo', city: 'Asuncion', source: 'casa-libre:py:agency', sourceRef: 1 },
      { email: 'ANA@inmo.com.py' }, { email: 'blocked@acme.com' }, { email: 'x@nope.com' }, { email: 'bad' },
    ] });
    expect(a.body).toMatchObject({ added: 1, total: 1, skipped: { invalid: 1, duplicate: 1, dnc: 2 } });
    const started = await api('post', `/workspaces/${wsA.uuid}/campaigns/${campaignId}/start`);
    expect(started.body.status).toBe('active');
    expect((await api('get', `/workspaces/${wsA.uuid}/campaigns/${campaignId}/recipients`)).body.recipients[0]).toMatchObject({ email: 'ana@inmo.com.py', status: 'queued', step: 0 });
    expect((await api('get', `/workspaces/${wsA.uuid}/send-log`)).body.entries).toEqual([]);
  });

  const sent = [];
  const deps = (now) => ({
    workspaces: async () => [wsA.uuid],
    accounts: async () => [{ email: 'gabriela@holacasalibre.com', status: { code: 1, label: 'Active' }, warmup: { score: 100 } }],
    received: async () => [],
    send: async (conn, msg) => { sent.push({ conn, msg }); return { id: `<m${sent.length}@x>`, via: conn.type }; },
    dns: async () => ({ checks: { spf: { ok: true }, dkim: { ok: true }, dmarc: { ok: true } } }),
    now: () => now,
    tracking: async () => ({ domains: { 'holacasalibre.com': { ok: true } } }),
  });

  it('sends nothing while the master switch is off (default)', async () => {
    expect(await tickWorkspace(wsA.uuid, deps(new Date('2027-01-04T15:00:00Z')))).toBe('off');
    expect(sent).toEqual([]);
  });

  it('with the master switch on and a login, sends the first step inside the rules and logs it', async () => {
    await saveCreds(wsA.uuid, 'gabriela@holacasalibre.com', { type: 'smtp', host: 'smtp.gmail.com', port: 465, user: 'gabriela@holacasalibre.com', password: 'app-pass' });
    await setMaster(wsA.uuid, true, 'test');
    await saveSending(wsA.uuid, { inboxes: { 'gabriela@holacasalibre.com': { days: ['mon', 'tue', 'wed', 'thu', 'fri'], hoursFrom: '09:00', hoursTo: '17:00', timezone: 'America/New_York' } } });
    _resetTick();
    expect(await tickWorkspace(wsA.uuid, deps(new Date('2027-01-04T23:30:00Z')))).toBe('waiting'); // 18:30 New York: outside hours
    expect(sent).toEqual([]);
    expect(await tickWorkspace(wsA.uuid, deps(new Date('2027-01-04T15:00:00Z')))).toBe('sent 1');
    expect(sent[0].msg).toMatchObject({ from: 'gabriela@holacasalibre.com', to: ['ana@inmo.com.py'], subject: 'Hola Ana' });
    expect(sent[0].msg.text).not.toMatch(/unsubscribe/i);
    // tracked by default, through the sending domain's own tracking address
    expect(sent[0].msg.html).toMatch(/<img src="https:\/\/track\.holacasalibre\.com\/t\/o\/[0-9a-f-]{36}\.gif"/);
    expect(sent[0].msg.html).not.toContain('lead-gen');
    const log = (await api('get', `/workspaces/${wsA.uuid}/send-log`)).body.entries;
    expect(log[0]).toMatchObject({ recipient: 'ana@inmo.com.py', status: 'delivered', step: 0 });
    const r = (await api('get', `/workspaces/${wsA.uuid}/campaigns/${campaignId}/recipients`)).body.recipients[0];
    expect(r).toMatchObject({ step: 1, status: 'queued', inbox: 'gabriela@holacasalibre.com' });
    // the next step waits for its delay
    expect(await tickWorkspace(wsA.uuid, deps(new Date('2027-01-04T16:00:00Z')))).toBe('waiting');
    expect(sent).toHaveLength(1);
    const camp = (await api('get', `/workspaces/${wsA.uuid}/campaigns/${campaignId}`)).body;
    expect(camp.stats).toMatchObject({ recipients: 1, sent: 1, delivered: 1 });
  });

  it('stops the sequence on a reply, also while sending is switched off', async () => {
    const d = deps(new Date('2027-01-05T15:00:00Z'));
    d.received = async () => [{ from_address_email: 'ana@inmo.com.py', subject: 'Re: Hola', timestamp_email: '2027-01-05T14:00:00Z', body: { text: 'interested' } }];
    await setMaster(wsA.uuid, false, 'test');
    const before = sent.filter((x) => !/^Campaign reply/.test(x.msg.subject)).length;
    expect(await tickWorkspace(wsA.uuid, d)).toBe('off');
    expect(sent.filter((x) => !/^Campaign reply/.test(x.msg.subject))).toHaveLength(before); // no campaign email while off
    const log = (await api('get', `/workspaces/${wsA.uuid}/send-log`)).body.entries[0];
    expect(log.status).toBe('replied');
    const r = (await api('get', `/workspaces/${wsA.uuid}/campaigns/${campaignId}/recipients`)).body.recipients[0];
    expect(r.status).toBe('replied');
    // the reply is forwarded to the team (rule: holacasalibre.com -> info@casa-libre.com), answerable straight to the lead
    const fwd = sent.find((x) => /^Campaign reply/.test(x.msg.subject));
    expect(fwd.msg).toMatchObject({ from: 'gabriela@holacasalibre.com', to: ['info@casa-libre.com'], replyTo: 'ana@inmo.com.py', subject: 'Campaign reply from ana@inmo.com.py: Re: Hola' });
    expect(fwd.msg.text).toMatch(/interested/);
    expect(fwd.msg.html).toMatch(/Campaign reply from ana@inmo\.com\.py to gabriela@holacasalibre\.com/);
    expect(fwd.msg.headers['X-Campaign-Reply']).toBe('ana@inmo.com.py');
    // a second look at the same mail does not forward it again
    const n = sent.length;
    await tickWorkspace(wsA.uuid, d);
    expect(sent).toHaveLength(n);
    await setMaster(wsA.uuid, false, 'test');
  });

  it('the switch can be on for some domains only (e.g. Casa-Libre on, lending off)', async () => {
    const st = await import('../src/connect/sending/settings.js');
    await setMaster(wsA.uuid, true, 'test', { domains: ['casalibreinmuebles.com'] });
    let s = await st.getSending(wsA.uuid);
    expect(s.master).toMatchObject({ enabled: true, domains: ['casalibreinmuebles.com'] });
    expect(st.masterOn(s, 'camila@casalibreinmuebles.com')).toBe(true);
    expect(st.masterOn(s, 'gabriela@holacasalibre.com')).toBe(false);
    expect(st.masterNote(s, 'ryan@moreborrowers.com')).toMatch(/only for casalibreinmuebles\.com, not for moreborrowers\.com/);
    expect(st.eligibility({ creds: { type: 'smtp' }, account: { status: { code: 1 }, warmup: { score: 100 } }, dns: { checks: { spf: { ok: true }, dkim: { ok: true }, dmarc: { ok: true } } }, master: st.masterOn(s, 'ryan@moreborrowers.com'), masterWhy: st.masterNote(s, 'ryan@moreborrowers.com') }).blockers.join()).toMatch(/only for casalibreinmuebles/);

    // a queued campaign on holacasalibre.com waits while only casalibreinmuebles.com is on
    const c = await api('post', `/workspaces/${wsA.uuid}/campaigns`).send({ name: 'Domains test', inboxes: ['gabriela@holacasalibre.com'], steps: [{ subject: 'Hola {{first_name}}', body: 'Hi' }] });
    await api('post', `/workspaces/${wsA.uuid}/campaigns/${c.body.id}/audience`).send({ recipients: [{ email: 'luis@obra.com.py', name: 'Luis Gomez' }] });
    await api('post', `/workspaces/${wsA.uuid}/campaigns/${c.body.id}/start`);
    _resetTick();
    const n = sent.length;
    expect(await tickWorkspace(wsA.uuid, deps(new Date('2027-01-06T15:00:00Z')))).toBe('waiting');
    expect(sent).toHaveLength(n);
    // switching holacasalibre.com on as well lets it send
    await setMaster(wsA.uuid, true, 'test', { domains: ['holacasalibre.com'] });
    expect((await st.getSending(wsA.uuid)).master.domains).toEqual(['casalibreinmuebles.com', 'holacasalibre.com']);
    expect(await tickWorkspace(wsA.uuid, deps(new Date('2027-01-06T15:00:00Z')))).toBe('sent 1');
    expect(sent.at(-1).msg.to).toEqual(['luis@obra.com.py']);
    // off for both = the whole switch is off
    await setMaster(wsA.uuid, false, 'test', { domains: ['casalibreinmuebles.com', 'holacasalibre.com'] });
    expect((await st.getSending(wsA.uuid)).master).toMatchObject({ enabled: false, domains: null });
    // whole workspace on, then one domain off: the others stay on
    await setMaster(wsA.uuid, true, 'test');
    await setMaster(wsA.uuid, false, 'test', { domains: ['moreborrowers.com'] });
    s = await st.getSending(wsA.uuid);
    expect(s.master.enabled).toBe(true);
    expect(s.master.domains).toContain('holacasalibre.com');
    expect(s.master.domains).not.toContain('moreborrowers.com');
    expect(st.cleanDomains(['Holacasalibre.com ', 'holacasalibre.com'])).toEqual(['holacasalibre.com']);
    expect(st.cleanDomains(['not a domain'])).toBe(null);
    await setMaster(wsA.uuid, false, 'test');
  });
});

describe('send through Gmail (Gmail API, like Instantly)', () => {
  let gm, mailer, settings, pubKey, saJson;
  const TOKEN = 'https://oauth2.googleapis.com/token';
  const SEND = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
  beforeAll(async () => {
    gm = await import('../src/mailer/gmail.js');
    mailer = await import('../src/mailer/index.js');
    settings = await import('../src/connect/sending/settings.js');
    const crypto = await import('node:crypto');
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    pubKey = publicKey;
    saJson = JSON.stringify({ type: 'service_account', project_id: 'lg-send', private_key_id: 'abcdef1234567890', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), client_email: 'sender@lg-send.iam.gserviceaccount.com', client_id: '123456789012345678901' });
  });
  beforeEach(() => gm._resetGmailTokens());
  afterAll(() => mailer.setMailerDeps({ fetch: null }));

  const fakeGoogle = (calls, { refuse = null } = {}) => async (url, opts) => {
    calls.push({ url, opts });
    if (url === TOKEN) {
      if (refuse) return new Response(JSON.stringify({ error: refuse, error_description: 'Client is unauthorized to retrieve access tokens using this method.' }), { status: 401 });
      return new Response(JSON.stringify({ access_token: 'ya29.test', expires_in: 3600 }), { status: 200 });
    }
    if (url === SEND) return new Response(JSON.stringify({ id: 'g1', threadId: 't1' }), { status: 200 });
    return new Response('{}', { status: 404 });
  };

  it('checks the service-account key and stores the private key encrypted', () => {
    expect(gm.cleanServiceAccount('not json').errors[0]).toMatch(/whole JSON key/);
    expect(gm.cleanServiceAccount({ type: 'authorized_user' }).errors.join(' ')).toMatch(/service_account/);
    const { value, errors } = gm.cleanServiceAccount(saJson);
    expect(errors).toEqual([]);
    expect(value).toMatchObject({ clientEmail: 'sender@lg-send.iam.gserviceaccount.com', clientId: '123456789012345678901', projectId: 'lg-send' });
    expect(value.privateKeyEnc).not.toMatch(/PRIVATE KEY/);
    expect(JSON.stringify(gm.publicServiceAccount(value))).not.toMatch(/privateKey|PRIVATE/);
  });

  it('sends as the inbox with a delegated token and the full message, and reuses the token', async () => {
    const calls = [];
    mailer.setMailerDeps({ fetch: fakeGoogle(calls) });
    const conn = { type: 'gmail', ...gm.cleanServiceAccount(saJson).value };
    const out = await mailer.sendMail(conn, { from: 'lauren@borrowerpipeline.com', fromName: 'Lauren Hayes', to: ['omar@airosofts.com'], subject: 'Quick question', text: 'Hi Omar', html: '<p>Hi Omar</p>' });
    expect(out).toMatchObject({ via: 'gmail', gmailId: 'g1', threadId: 't1' });
    expect(out.id).toMatch(/^<.+@borrowerpipeline\.com>$/);
    const jwt = (await import('jsonwebtoken')).default;
    const claims = jwt.verify(new URLSearchParams(calls[0].opts.body).get('assertion'), pubKey, { algorithms: ['RS256'] });
    expect(claims).toMatchObject({ iss: 'sender@lg-send.iam.gserviceaccount.com', sub: 'lauren@borrowerpipeline.com', scope: 'https://www.googleapis.com/auth/gmail.send', aud: TOKEN });
    expect(calls[1].opts.headers.Authorization).toBe('Bearer ya29.test');
    const raw = Buffer.from(JSON.parse(calls[1].opts.body).raw, 'base64url').toString();
    expect(raw).toMatch(/From: Lauren Hayes <lauren@borrowerpipeline\.com>/);
    expect(raw).toMatch(/To: omar@airosofts\.com/);
    expect(raw).toMatch(/Subject: Quick question/);
    expect(raw).not.toMatch(/unsubscribe/i);
    await mailer.sendMail(conn, { from: 'lauren@borrowerpipeline.com', to: ['omar@airosofts.com'], subject: 'Again', text: 'x' });
    expect(calls.filter((c) => c.url === TOKEN)).toHaveLength(1);
  });

  it('explains a missing domain-wide delegation in plain words', async () => {
    mailer.setMailerDeps({ fetch: fakeGoogle([], { refuse: 'unauthorized_client' }) });
    const conn = { type: 'gmail', ...gm.cleanServiceAccount(saJson).value };
    await expect(mailer.sendMail(conn, { from: 'camila@casalibreinmuebles.com', to: ['omar@airosofts.com'], subject: 's', text: 't' }))
      .rejects.toThrow(/Domain-wide delegation.*123456789012345678901.*gmail\.send/);
    await expect(mailer.sendMail({ type: 'gmail' }, { from: 'a@b.com', to: ['c@d.com'], subject: 's', text: 't' })).rejects.toThrow(/service account/);
  });

  it('an inbox can be set to Gmail only after the workspace has a service account; the key never leaves Lead Gen', async () => {
    const owner = (m, p) => request(app)[m](`/api/workspaces/${wsA.uuid}/connect${p}`).set(auth(ownerA));
    const inbox = 'diego@casalibreinmuebles.com';
    await expect(settings.saveCreds(wsA.uuid, inbox, { type: 'gmail' })).rejects.toThrow(/service account first/);
    const put = await owner('put', '/sending/gmail').send({ serviceAccount: saJson });
    expect(put.status).toBe(200);
    expect(put.body.gmail).toMatchObject({ clientEmail: 'sender@lg-send.iam.gserviceaccount.com', clientId: '123456789012345678901' });
    expect(JSON.stringify(put.body)).not.toMatch(/PRIVATE KEY|privateKeyEnc/);
    expect((await owner('put', '/sending/gmail').send({ serviceAccount: '{}' })).status).toBe(400);
    const pub = await settings.saveCreds(wsA.uuid, inbox, { type: 'gmail' });
    expect(pub[inbox]).toMatchObject({ type: 'gmail', serviceAccount: 'sender@lg-send.iam.gserviceaccount.com' });
    const creds = await settings.getCreds(wsA.uuid);
    expect(settings.mailerConnection(creds[inbox])).toMatchObject({ type: 'gmail', clientEmail: 'sender@lg-send.iam.gserviceaccount.com' });
    expect(settings.eligibility({ creds: creds[inbox] }).connected).toBe(true);
    expect(settings.eligibility({ creds: { type: 'gmail' } }).blockers.join(' ')).toMatch(/no Google service account/);
    const view = await owner('get', '/sending');
    expect(view.body.gmail.clientEmail).toBe('sender@lg-send.iam.gserviceaccount.com');
    expect(JSON.stringify(view.body)).not.toMatch(/PRIVATE KEY|privateKeyEnc/);
    const v1 = (await api('get', `/workspaces/${wsA.uuid}/sending`)).body;
    expect(JSON.stringify(v1)).not.toMatch(/PRIVATE KEY|privateKeyEnc/);
    expect((await owner('delete', '/sending/gmail')).status).toBe(409); // still used by an inbox
    mailer.setMailerDeps({ fetch: fakeGoogle([], { refuse: 'unauthorized_client' }) });
    const chk = await owner('post', '/sending/gmail/check').send({ inboxes: [inbox] });
    expect(chk.body.results[0]).toMatchObject({ inbox, ok: false });
    await settings.saveCreds(wsA.uuid, inbox, null);
    expect((await owner('delete', '/sending/gmail')).status).toBe(200);
    expect((await owner('get', '/sending')).body.gmail).toBeNull();
  });
});

describe('open / click tracking through per-domain tracking addresses', () => {
  let tr, store;
  beforeAll(async () => {
    tr = await import('../src/connect/sending/tracking.js');
    store = await import('../src/connect/sending/store.js');
  });
  const pingFetch = (body, status = 200) => async (url) => ({ ok: status < 400, status, url, json: async () => body });

  it('a tracking address counts only when it answers with this server\'s id', async () => {
    expect(tr.trackingHostFor('MoreBorrowers.com')).toBe('track.moreborrowers.com');
    expect((await tr.checkTrackingHost('moreborrowers.com', { fetchImpl: pingFetch({ id: tr.instanceId() }) })).ok).toBe(true);
    expect((await tr.checkTrackingHost('moreborrowers.com', { fetchImpl: pingFetch({ id: 'someone-else' }) })).error).toMatch(/not from this Lead Gen server/);
    expect((await tr.checkTrackingHost('moreborrowers.com', { fetchImpl: pingFetch({}, 404) })).error).toMatch(/AiroBase/);
    const nx = async () => { const e = new Error('fetch failed'); e.cause = { code: 'ENOTFOUND' }; throw e; };
    expect((await tr.checkTrackingHost('moreborrowers.com', { fetchImpl: nx })).error).toMatch(/No DNS record for track\.moreborrowers\.com.*Custom domain.*TXT \+ A/);
  });

  it('stores check results and re-checks a failing address only after 10 minutes', async () => {
    let calls = 0;
    const f = async (...a) => { calls += 1; return pingFetch({ id: 'nope' })(...a); };
    const t0 = Date.parse('2027-01-04T15:00:00Z');
    const a = await tr.verifyTracking('ws-tr', ['lendergrowthhq.com'], { fetchImpl: f, now: t0 });
    expect(a.domains['lendergrowthhq.com']).toMatchObject({ ok: false, host: 'track.lendergrowthhq.com' });
    await tr.verifyTracking('ws-tr', ['lendergrowthhq.com'], { fetchImpl: f, now: t0 + 5 * 60e3 });
    expect(calls).toBe(1);
    const b = await tr.verifyTracking('ws-tr', ['lendergrowthhq.com'], { fetchImpl: pingFetch({ id: tr.instanceId() }), now: t0 + 11 * 60e3 });
    expect(b.domains['lendergrowthhq.com'].ok).toBe(true);
    expect(tr.trackingBase(b, 'Sarah@LenderGrowthHQ.com')).toBe('https://track.lendergrowthhq.com');
    expect(tr.trackingBase(b, 'x@other.com')).toBeNull();
  });

  it('tracking is on by default, and an inbox may not send while its tracking address fails', () => {
    expect(INBOX_DEFAULTS).toMatchObject({ trackOpens: true, trackClicks: true });
    const base = { creds: { type: 'smtp' }, account: { status: { code: 1 }, warmup: { score: 100 } }, dns: { checks: { spf: { ok: true }, dkim: { ok: true }, dmarc: { ok: true } } }, master: true };
    expect(eligibility({ ...base, tracking: { needed: true, ok: false, host: 'track.a.com', error: 'No DNS record' } }).blockers.join()).toMatch(/Tracking address track\.a\.com is not working yet: No DNS record/);
    expect(eligibility({ ...base, tracking: { needed: true, ok: true, host: 'track.a.com' } }).canSend).toBe(true);
    expect(eligibility({ ...base, tracking: { needed: false, ok: false, host: 'track.a.com' } }).canSend).toBe(true);
  });

  it('serves the ping and the pixel on tracking addresses; everything else there goes to the company site', async () => {
    const ping = await request(app).get('/t/ping').set('Host', 'track.moreborrowers.com');
    expect(ping.body).toEqual({ ok: true, app: 'lead-gen-tracking', id: tr.instanceId() });
    const gif = await request(app).get('/t/o/00000000-0000-0000-0000-000000000000.gif').set('Host', 'track.moreborrowers.com');
    expect(gif.status).toBe(200);
    expect(gif.headers['content-type']).toMatch(/image\/gif/);
    const home = await request(app).get('/').set('Host', 'track.moreborrowers.com');
    expect(home.status).toBe(302);
    expect(home.headers.location).toBe('https://moreborrowers.com/');
    expect((await request(app).get('/api/health').set('Host', 'track.moreborrowers.com')).status).toBe(302);
    expect((await request(app).get('/api/health')).status).toBe(200);
  });

  it('records the first open and the first click (a click also counts as an open); stats show rates', async () => {
    const c = await store.createCampaign(wsA.uuid, { name: 'Track test', inboxes: ['gabriela@holacasalibre.com'], steps: [{ subject: 's', body: 'b' }] }, 'test').catch(() => null);
    const campaignId = c?.id || null;
    const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
    for (const id of ids) await store.insertLog({ id, workspace_uuid: wsA.uuid, campaign_id: campaignId, recipient: `${id.slice(0, 4)}@x.com`, inbox: 'gabriela@holacasalibre.com', step: 0, subject: 's', status: 'delivered', sent_at: new Date().toISOString() });
    // HEAD (link scanners) is not counted
    await request(app).head(`/t/c/${ids[0]}?u=${encodeURIComponent('https://casa-libre.com.py')}`).set('Host', 'track.holacasalibre.com');
    await new Promise((r) => setTimeout(r, 30));
    expect((await store.getLog(ids[0])).clicked_at).toBeFalsy();
    const click = await request(app).get(`/t/c/${ids[0]}?u=${encodeURIComponent('https://casa-libre.com.py/x?a=1&b=2')}`).set('Host', 'track.holacasalibre.com');
    expect(click.status).toBe(302);
    expect(click.headers.location).toBe('https://casa-libre.com.py/x?a=1&b=2');
    await request(app).get(`/t/o/${ids[1]}.gif`).set('Host', 'track.holacasalibre.com');
    await new Promise((r) => setTimeout(r, 30));
    const l0 = await store.getLog(ids[0]);
    expect(l0).toMatchObject({ status: 'clicked' });
    expect(l0.clicked_at).toBeTruthy();
    expect(l0.opened_at).toBeTruthy();
    expect((await store.getLog(ids[1])).status).toBe('opened');
    expect((await request(app).get(`/t/c/${ids[0]}?u=javascript:alert(1)`)).status).toBe(400);
    if (campaignId) {
      const camp = (await request(app).get(`/api/workspaces/${wsA.uuid}/connect/audit`).set(auth(ownerA))).status; // owner still works
      expect(camp).toBe(200);
      const list = await store.listCampaigns(wsA.uuid);
      const s = list.find((x) => x.id === campaignId).stats;
      expect(s).toMatchObject({ delivered: 2, opened: 2, clicked: 1, openRate: 100, clickRate: 50 });
    }
  });

  it('owner and API views list each sending domain with its DNS record', async () => {
    const v = tr.trackingView('holacasalibre.com', null, { LEADGEN_PUBLIC_URL: 'https://lead-gen.apps.airosofts.com' });
    expect(v).toMatchObject({ host: 'track.holacasalibre.com', ok: false, dns: { type: 'A', name: 'track' } });
    const res = await request(app).get(`/api/workspaces/${wsA.uuid}/connect/tracking`).set(auth(ownerA));
    expect(res.status).toBe(200);
    expect(res.body.domains.map((d) => d.host)).toContain('track.holacasalibre.com');
  });
});

describe('Results: campaigns with open / click rates and every sent email', () => {
  let store;
  beforeAll(async () => { store = await import('../src/connect/sending/store.js'); });

  it('sums campaign stats with the same rates (tests never counted)', () => {
    const t = store.sumStats([{ stats: { sent: 10, delivered: 8, opened: 4, clicked: 2, replied: 1, bounced: 2 } }, { stats: { sent: 10, delivered: 10, opened: 5, clicked: 1, replied: 0, bounced: 0 } }]);
    expect(t).toMatchObject({ sent: 20, delivered: 18, opened: 9, clicked: 3, replied: 1, bounced: 2, openRate: 50, clickRate: 16.7, replyRate: 5.6, bounceRate: 10 });
    expect(store.sumStats([])).toMatchObject({ sent: 0, openRate: null, clickRate: null });
  });

  it('owner sees campaigns with rates and the sent emails, tests marked and filterable', async () => {
    const c = await store.createCampaign(wsA.uuid, { name: 'Results test', inboxes: ['carlos@holacasalibre.com'], steps: [{ subject: 's', body: 'b' }] }, 'test');
    const at = new Date().toISOString();
    await store.insertLog({ id: '33333333-3333-4333-8333-333333333333', workspace_uuid: wsA.uuid, campaign_id: c.id, recipient: 'r1@x.com', inbox: 'carlos@holacasalibre.com', step: 0, subject: 'Hola', status: 'clicked', sent_at: at, opened_at: at, clicked_at: at });
    await store.insertLog({ id: '44444444-4444-4444-8444-444444444444', workspace_uuid: wsA.uuid, campaign_id: null, recipient: 'me@x.com', inbox: 'carlos@holacasalibre.com', step: null, subject: 'Test', status: 'test', sent_at: at, opened_at: at, test: true });

    const r = await request(app).get(`/api/workspaces/${wsA.uuid}/connect/results`).set(auth(ownerA));
    expect(r.status).toBe(200);
    expect(r.body.campaigns.find((x) => x.id === c.id).stats).toMatchObject({ sent: 1, delivered: 1, opened: 1, clicked: 1, openRate: 100, clickRate: 100 });
    expect(r.body.totals.sent).toBeGreaterThanOrEqual(1);

    const all = await request(app).get(`/api/workspaces/${wsA.uuid}/connect/results/sent`).set(auth(ownerA));
    expect(all.status).toBe(200);
    const real = all.body.entries.find((e) => e.id === '33333333-3333-4333-8333-333333333333');
    expect(real).toMatchObject({ campaignName: 'Results test', test: false });
    expect(real.clickedAt).toBeTruthy();
    expect(all.body.entries.find((e) => e.id === '44444444-4444-4444-8444-444444444444')).toMatchObject({ test: true, campaignName: null });

    const tests = await request(app).get(`/api/workspaces/${wsA.uuid}/connect/results/sent?test=only`).set(auth(ownerA));
    expect(tests.body.entries.every((e) => e.test)).toBe(true);
    const clicked = await request(app).get(`/api/workspaces/${wsA.uuid}/connect/results/sent?clicked=1&test=hide`).set(auth(ownerA));
    expect(clicked.body.entries.map((e) => e.id)).toContain('33333333-3333-4333-8333-333333333333');
    expect(clicked.body.entries.every((e) => e.clickedAt && !e.test)).toBe(true);

    expect((await request(app).get(`/api/workspaces/${wsA.uuid}/connect/results`)).status).toBe(401);
  });
});
