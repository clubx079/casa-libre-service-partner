import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import { createFakePostgrest } from './helpers/fakePostgrest.js';
import { config } from '../src/config.js';
import { connect, disconnect } from '../src/db.js';
import { createApp, seedAdmin } from '../src/app.js';
import { shapeAccount, summarizeAccounts, domainHealth, shapeVitals, warmupPatch, toPct, fromPct, shapeCampaign, shapeSentEmail } from '../src/instantly/view.js';
import { clearInstantlyCache } from '../src/instantly/routes.js';

// ---------- pure helpers ----------

describe('instantly view helpers', () => {
  const now = Date.parse('2026-12-20T12:00:00Z');
  const raw = {
    email: 'diego@outreach.com', first_name: 'Diego', last_name: 'F', provider_code: 2, status: 1, warmup_status: 1,
    stat_warmup_score: 94, timestamp_warmup_start: '2026-12-14T00:00:00Z', daily_limit: 30,
    warmup: { limit: 10, increment: '1', reply_rate: 0.3, warmup_custom_ftag: 'abc123', advanced: { read_emulation: true, weekday_only: false, open_rate: 0.95 } },
  };
  const analytics = {
    daily: { '2026-12-15': { sent: 1, landed_inbox: 1, received: 1 }, '2026-12-19': { sent: 5, landed_inbox: 4, landed_spam: 1, received: 5 }, '2026-12-01': { sent: 9, landed_inbox: 9 } },
    aggregate: { sent: 15, landed_inbox: 14, landed_spam: 1, received: 6, health_score: 94, health_score_label: '94%' },
  };

  it('shapes an account: status, warm-up, last 7 days, settings in percent', () => {
    const a = shapeAccount(raw, analytics, now);
    expect(a).toMatchObject({ email: 'diego@outreach.com', domain: 'outreach.com', name: 'Diego F', provider: 'Google' });
    expect(a.status).toMatchObject({ code: 1, label: 'Active' });
    expect(a.warmup).toMatchObject({ on: true, label: 'Warming up', days: 6, score: 94 });
    expect(a.warmup.last7).toEqual({ sent: 6, inbox: 5, spam: 1, received: 6 }); // Dec 1 is outside the 7 days
    expect(a.warmup.daily.map((d) => d.date)).toEqual(['2026-12-01', '2026-12-15', '2026-12-19']);
    expect(a.settings).toMatchObject({ limit: 10, increment: '1', replyRatePct: 30, filterTag: 'abc123', openRatePct: 95, readEmulation: true, weekdayOnly: false });
  });

  it('labels errors and problems', () => {
    const a = shapeAccount({ ...raw, status: -1, warmup_status: -1, status_message: { e_message: 'invalid grant' } }, {}, now);
    expect(a.status).toMatchObject({ label: 'Connection error', tone: 'bad', message: 'invalid grant' });
    expect(a.warmup).toMatchObject({ label: 'Banned', on: false });
  });

  it('summarizes the inboxes', () => {
    const list = [shapeAccount(raw, analytics, now), shapeAccount({ ...raw, email: 'c@other.com', warmup_status: 0, status: 2, stat_warmup_score: 0 }, {}, now)];
    const s = summarizeAccounts(list);
    expect(s).toMatchObject({ total: 2, active: 1, paused: 1, warming: 1, warmupOff: 1, avgScore: 94, lowScore: 0, domains: ['other.com', 'outreach.com'] });
    expect(s.last7).toMatchObject({ sent: 6, inbox: 5, spam: 1 });
    expect(s.byDomain['outreach.com']).toMatchObject({ inboxes: 1, warming: 1, score: 94, state: 'scored', lowest: null });
    expect(s.byDomain['other.com']).toMatchObject({ inboxes: 1, warming: 0, score: null, state: 'off' });
  });

  it('prefers the live warm-up analytics score over the lagging account score', () => {
    const a = shapeAccount({ ...raw, stat_warmup_score: 0 }, { aggregate: { sent: 1, landed_inbox: 1, health_score: 100 } }, now);
    expect(a.warmup.score).toBe(100);
    expect(shapeAccount({ ...raw, stat_warmup_score: 77 }, {}, now).warmup.score).toBe(77);
  });

  it('scores a domain from its inboxes, weighted by warm-up emails sent', () => {
    const acc = (email, score, sent, on = true) => ({
      email, domain: 'd.com', status: { code: 1 }, warmup: { on, code: on ? 1 : 0, score, days: 3, totals: { sent }, last7: { sent, inbox: sent, spam: 0 } },
    });
    const h = domainHealth([acc('a@d.com', 100, 30), acc('b@d.com', 70, 10)])['d.com'];
    expect(h).toMatchObject({ score: 93, state: 'scored', inboxes: 2, warming: 2, lowest: { email: 'b@d.com', score: 70 } });
    expect(domainHealth([acc('a@d.com', 0, 0)])['d.com']).toMatchObject({ score: null, state: 'starting' });
  });

  it('shapes the DNS check by domain', () => {
    const v = shapeVitals({ success_list: [{ domain: 'a.com', allPass: true, mx: true, spf: true, dkim: true, dmarc: true }], failure_list: [{ domain: 'B.com', allPass: false, mx: true, spf: true, dkim: false, dmarc: false, indeterminate: ['dmarc'] }] });
    expect(v['a.com']).toMatchObject({ mx: 'ok', dkim: 'ok', allPass: true });
    expect(v['b.com']).toMatchObject({ dkim: 'missing', dmarc: 'unknown', allPass: false });
  });

  it('builds the warm-up PATCH over the current settings, and rejects bad values', () => {
    expect(toPct(0.3)).toBe(30); expect(fromPct(30)).toBe(0.3);
    const { body, errors } = warmupPatch({ limit: 12, increment: '2', replyRatePct: 35, weekdayOnly: true }, { warmup: raw.warmup });
    expect(errors).toEqual([]);
    expect(body.warmup).toMatchObject({ limit: 12, increment: '2', reply_rate: 0.35, warmup_custom_ftag: 'abc123' });
    expect(body.warmup.advanced).toMatchObject({ weekday_only: true, read_emulation: true, open_rate: 0.95 });
    expect(warmupPatch({ increment: '0' }).errors[0]).toMatch(/would send nothing/);
    expect(warmupPatch({ limit: 0 }).errors[0]).toMatch(/1 to 100/);
    expect(warmupPatch({ replyRatePct: 150 }).errors[0]).toMatch(/0 to 100/);
    expect(warmupPatch({}).body.warmup).toEqual({}); // nothing set, nothing changed
  });
});

// ---------- routes, with Instantly replaced by a fake ----------

let app; const ws = {};
const ADMIN = { email: 'admin@example.com', password: 'admin-pass-123' };
const realFetch = globalThis.fetch;
const calls = [];
let campaignItems = [];
const mailItems = [
  { id: 'm1', thread_id: 't1', eaccount: 'camila@outreach.com', ue_type: 1, from_address_email: 'camila@outreach.com', to_address_email_list: 'lead@acme.com', subject: 'Hello', timestamp_email: '2026-12-14T10:00:00Z', body: { html: '<p>Hi <b>there</b></p>' }, is_unread: 0 },
  { id: 'm2', thread_id: 't1', eaccount: 'camila@outreach.com', ue_type: 2, from_address_email: 'lead@acme.com', to_address_email_list: 'camila@outreach.com', subject: 'Re: Hello', timestamp_email: '2026-12-14T12:00:00Z', body: { text: 'Sounds good' }, is_unread: 1 },
  { id: 'x1', thread_id: 'tx', eaccount: 'someone@other.com', ue_type: 2, from_address_email: 'a@b.com', to_address_email_list: 'someone@other.com', subject: 'Not ours', timestamp_email: '2026-12-14T12:00:00Z', body: { text: 'x' } },
];
const accounts = [
  { email: 'diego@outreach.com', status: 1, warmup_status: 0, provider_code: 2, stat_warmup_score: 0 },
  { email: 'camila@outreach.com', status: 1, warmup_status: 1, provider_code: 2, stat_warmup_score: 92, warmup: { limit: 10, increment: '1', reply_rate: 0.3 } },
];
function fakeInstantly(url, init = {}) {
  const u = new URL(url);
  if (u.hostname !== 'api.instantly.ai') return realFetch(url, init);
  const method = init.method || 'GET'; const path = u.pathname.replace('/api/v2', '');
  const body = init.body ? JSON.parse(init.body) : null;
  calls.push({ method, path, body, auth: init.headers?.authorization });
  const json = (v, status = 200) => Promise.resolve(new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } }));
  if (init.headers?.authorization !== 'Bearer inst_test') return json({ message: 'Unauthorized' }, 401);
  if (method === 'GET' && path === '/accounts') return json({ items: accounts, next_starting_after: null });
  if (path === '/accounts/analytics/daily') return json([]);
  if (method === 'GET' && path.startsWith('/accounts/')) return json(accounts.find((a) => a.email === decodeURIComponent(path.split('/')[2])) || {});
  if (path === '/accounts/warmup-analytics') return json({ email_date_data: { 'camila@outreach.com': { '2026-12-19': { sent: 4, landed_inbox: 4, received: 4 } } }, aggregate_data: { 'camila@outreach.com': { sent: 4, landed_inbox: 4, health_score: 100 } } });
  if (path === '/accounts/test/vitals') return json({ success_list: [{ domain: 'outreach.com', allPass: true, mx: true, spf: true, dkim: true, dmarc: true }], failure_list: [] });
  if (path === '/campaigns') return json({ items: campaignItems });
  if (path === '/campaigns/analytics') return json(campaignItems.map((c) => ({ campaign_id: c.id, leads_count: 1, contacted_count: 1, emails_sent_count: 1, reply_count_unique: 0, bounced_count: 0 })));
  if (method === 'GET' && path === '/emails' && !u.searchParams.get('campaign_id')) {
    const sp = u.searchParams;
    let items = mailItems;
    if (sp.get('eaccount')) items = items.filter((e) => e.eaccount === sp.get('eaccount'));
    if (sp.get('email_type') === 'received') items = items.filter((e) => e.ue_type === 2);
    if (sp.get('email_type') === 'sent') items = items.filter((e) => e.ue_type === 1);
    if (sp.get('thread_id')) items = items.filter((e) => e.thread_id === sp.get('thread_id'));
    return json({ items, next_starting_after: null });
  }
  if (path === '/emails/unread/count') return json({ count: 1 });
  if (method === 'GET' && path === '/emails') return json({ items: u.searchParams.get('campaign_id') === 'c1' ? [{ id: 'e1', from_address_email: 'gabriela@outreach.com', to_address_email_list: 'omar@example.com', subject: 'Test', timestamp_email: '2026-12-14T14:30:34.000Z', ue_type: 1, body: { text: 'secret body' } }] : [] });
  if (path === '/accounts/warmup/enable' || path === '/accounts/warmup/disable') return json({ id: 'job1', status: 'pending' });
  if (method === 'PATCH') return json({ ok: true });
  if (/\/(pause|resume|mark-fixed)$/.test(path)) return json({ ok: true });
  return json({ message: 'not found' }, 404);
}

beforeAll(async () => {
  Object.assign(config, { jwtSecret: 'test-secret', encryptionKey: 'a'.repeat(64), adminEmail: ADMIN.email, adminPassword: ADMIN.password, defaultDailyQuota: 100 });
  await connect({ url: 'https://x.app.example.test', key: 'sk_test', fetchImpl: createFakePostgrest('app.example.test').fetchImpl });
  await seedAdmin();
  app = createApp();
  const admin = (await request(app).post('/api/auth/login').send({ kind: 'admin', ...ADMIN })).body.token;
  for (const name of ['Alpha', 'Beta']) {
    const w = (await request(app).post('/api/admin/workspaces').set({ authorization: `Bearer ${admin}` }).send({ name })).body;
    const login = (await request(app).post('/api/auth/login').send({ kind: 'user', ...w.credentials })).body;
    ws[name] = { uuid: w.uuid, token: login.token, admin };
  }
}, 120000);

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); clearInstantlyCache(); calls.length = 0; campaignItems = []; });
afterAll(async () => { await disconnect(); });

const as = (name) => ({ authorization: `Bearer ${ws[name].token}` });
const url = (name, p = '') => `/api/workspaces/${ws[name].uuid}/email/instantly${p}`;
const connected = (only) => { vi.stubEnv('INSTANTLY_API_KEY', 'inst_test'); vi.stubEnv('INSTANTLY_WORKSPACE_UUID', only || ''); vi.stubGlobal('fetch', fakeInstantly); };

describe('instantly routes', () => {
  it('says not configured without the key', async () => {
    vi.stubEnv('INSTANTLY_API_KEY', '');
    const r = await request(app).get(url('Alpha')).set(as('Alpha'));
    expect(r.body).toMatchObject({ configured: false });
  });

  it('only the chosen workspace sees Instantly', async () => {
    connected(ws.Alpha.uuid);
    expect((await request(app).get(url('Beta')).set(as('Beta'))).body).toMatchObject({ configured: false, reason: expect.stringMatching(/another workspace/) });
    expect((await request(app).get(url('Alpha')).set(as('Alpha'))).body.configured).toBe(true);
  });

  it('needs a login for the workspace', async () => {
    connected();
    expect((await request(app).get(url('Alpha')).set(as('Beta'))).status).toBe(403);
    expect((await request(app).get(url('Alpha'))).status).toBe(401);
  });

  it('returns shaped inboxes, summary and the no-sending guard', async () => {
    connected();
    const r = await request(app).get(url('Alpha')).set(as('Alpha'));
    expect(r.status).toBe(200);
    expect(r.body.accounts.map((a) => a.email)).toEqual(['camila@outreach.com', 'diego@outreach.com']);
    expect(r.body.summary).toMatchObject({ total: 2, warming: 1, warmupOff: 1 });
    expect(r.body.guard).toEqual({ campaigns: 0, activeCampaigns: 0, campaignSent30: 0 });
    // the account without a warm-up object in the list was read on its own
    expect(calls.some((c) => c.method === 'GET' && c.path === '/accounts/diego%40outreach.com')).toBe(true);
    // never anything that sends
    expect(calls.every((c) => c.method === 'GET' || ['/accounts/warmup-analytics'].includes(c.path))).toBe(true);
  });

  it('DNS check by domain', async () => {
    connected();
    const r = await request(app).post(url('Alpha', '/vitals')).set(as('Alpha'));
    expect(r.body.domains['outreach.com']).toMatchObject({ dkim: 'ok', allPass: true });
    expect(calls.find((c) => c.path === '/accounts/test/vitals').body).toEqual({ accounts: ['camila@outreach.com', 'diego@outreach.com'] });
  });

  it('owner turns warm-up on; unknown inboxes are refused', async () => {
    connected();
    const ok = await request(app).post(url('Alpha', '/warmup')).set(as('Alpha')).send({ emails: ['Diego@outreach.com'], on: true });
    expect(ok.body).toMatchObject({ ok: true, on: true, emails: ['diego@outreach.com'] });
    expect(calls.find((c) => c.path === '/accounts/warmup/enable').body).toEqual({ emails: ['diego@outreach.com'] });
    const bad = await request(app).post(url('Alpha', '/warmup')).set(as('Alpha')).send({ emails: ['someone@else.com'], on: true });
    expect(bad.status).toBe(400);
  });

  it('saves warm-up settings merged over the current ones', async () => {
    connected();
    const r = await request(app).post(url('Alpha', '/settings')).set(as('Alpha')).send({ emails: ['camila@outreach.com'], settings: { limit: 15, replyRatePct: 40 } });
    expect(r.body).toMatchObject({ ok: true, emails: ['camila@outreach.com'] });
    const patch = calls.find((c) => c.method === 'PATCH');
    expect(patch.path).toBe('/accounts/camila%40outreach.com');
    expect(patch.body).toEqual({ warmup: { limit: 15, increment: '1', reply_rate: 0.4 } });
    const bad = await request(app).post(url('Alpha', '/settings')).set(as('Alpha')).send({ emails: ['camila@outreach.com'], settings: { increment: '0' } });
    expect(bad.status).toBe(400);
  });

  it('pause / resume an inbox', async () => {
    connected();
    expect((await request(app).post(url('Alpha', '/accounts/diego%40outreach.com/pause')).set(as('Alpha'))).body).toMatchObject({ ok: true, action: 'pause' });
    expect(calls.some((c) => c.path === '/accounts/diego%40outreach.com/pause' && c.method === 'POST')).toBe(true);
    expect((await request(app).post(url('Alpha', '/accounts/nobody%40x.com/resume')).set(as('Alpha'))).status).toBe(404);
  });

  it('lists Instantly campaigns read-only, with counts and the emails sent (no bodies)', async () => {
    connected();
    campaignItems = [{ id: 'c1', name: 'Test - one email', status: 1, email_list: ['gabriela@outreach.com'], text_only: true, open_tracking: false, timestamp_created: '2026-12-14T14:00:00Z', sequences: [{ steps: [{ type: 'email', variants: [{ subject: 'Test', body: 'Hi' }] }] }] }];
    const r = await request(app).get(url('Alpha', '/campaigns')).set(as('Alpha'));
    expect(r.status).toBe(200);
    expect(r.body.campaigns[0]).toMatchObject({ id: 'c1', status: 'Active', from: ['gabriela@outreach.com'], subject: 'Test', steps: 1, leads: 1, sent: 1, replies: 0, opens: null });
    const e = await request(app).get(url('Alpha', '/campaigns/c1/emails')).set(as('Alpha'));
    expect(e.body.emails).toEqual([{ id: 'e1', from: 'gabriela@outreach.com', to: 'omar@example.com', subject: 'Test', sentAt: '2026-12-14T14:30:34.000Z', kind: 'sent' }]);
    expect((await request(app).get(url('Alpha', '/campaigns/other/emails')).set(as('Alpha'))).status).toBe(404);
    // read-only: nothing but GETs went to Instantly
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('mailbox: folders per inbox, threads with bodies, read-only', async () => {
    connected();
    const inbox = await request(app).get(url('Alpha', '/mail?account=camila%40outreach.com&folder=inbox')).set(as('Alpha'));
    expect(inbox.body.emails.map((e) => e.id)).toEqual(['m2']);
    expect(inbox.body.emails[0]).toMatchObject({ threadId: 't1', folder: 'inbox', from: 'lead@acme.com', unread: true, snippet: 'Sounds good' });
    expect(inbox.body.emails[0].html).toBeUndefined();
    const sent = await request(app).get(url('Alpha', '/mail?account=camila%40outreach.com&folder=sent')).set(as('Alpha'));
    expect(sent.body.emails.map((e) => e.id)).toEqual(['m1']);
    expect(sent.body.emails[0].snippet).toBe('Hi there');
    expect((await request(app).get(url('Alpha', '/mail?account=nobody%40x.com')).set(as('Alpha'))).status).toBe(404);
    const t = await request(app).get(url('Alpha', '/mail/thread/t1')).set(as('Alpha'));
    expect(t.body.messages.map((m) => m.id)).toEqual(['m1', 'm2']); // oldest first
    expect(t.body.messages[0].html).toBe('<p>Hi <b>there</b></p>');
    // a thread of an inbox that is not this workspace's is refused
    expect((await request(app).get(url('Alpha', '/mail/thread/tx')).set(as('Alpha'))).status).toBe(404);
    expect((await request(app).get(url('Alpha', '/mail/unread')).set(as('Alpha'))).body).toEqual({ count: 1 });
    expect(calls.every((c) => c.method === 'GET' || c.path === '/accounts/warmup-analytics')).toBe(true);
  });

  it('shapes campaign status labels', () => {
    expect(shapeCampaign({ id: 'x', status: 2 }).status).toBe('Paused');
    expect(shapeCampaign({ id: 'x', status: -2 })).toMatchObject({ status: 'Bounce protection', statusTone: 'bad', sent: 0 });
    expect(shapeSentEmail({ id: 'r', ue_type: 2, timestamp_created: 't' }).kind).toBe('reply received');
  });

  it('a wrong key gives a clear error', async () => {
    vi.stubEnv('INSTANTLY_API_KEY', 'wrong'); vi.stubGlobal('fetch', fakeInstantly);
    const r = await request(app).get(url('Alpha')).set(as('Alpha'));
    expect(r.status).toBe(502);
    expect(r.body.error).toMatch(/refused the API key/);
  });
});
