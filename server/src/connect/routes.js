// Connected-apps API v1: /api/connect/v1/... (Bearer key, see keys.js) and the owner's key management under
// /api/workspaces/:uuid/connect/... (Lead Gen login). Contract: every answer is JSON, errors are
// { error, code }; lists are paginated (limit / offset, total, next) and take ?updated_since=.
// Instantly is warm-up + health only here too: nothing creates, launches or resumes an Instantly campaign or sends
// through Instantly. Sending goes through our own sender (sending/tick.js) and only when the master switch is on.
import express from 'express';
import { publicServiceAccount, gmailAccessToken } from '../mailer/gmail.js';
import { col } from '../db.js';
import { requireOwner } from '../auth.js';
import { localSafe } from '../localSafe.js';
import { summarizeAccounts, warmupPatch, domainOf } from '../instantly/view.js';
import { instantlyFor, instantlyAccounts, instantlyChanged, InstantlyError } from '../instantly/routes.js';
import { shapeMailItem, shapeMailMessage, MAIL_FOLDERS } from '../instantly/view.js';
import { SALES_STATUSES } from '../lender/leadView.js';
import {
  PERMISSIONS, PERM_KEYS, CONSUMERS, cleanKeyInput, createKey, listKeys, getKey, updateKey, revokeKey, publicKey, verifyToken, touchKey,
  rateCheck, hasPerm, workspaceAllowed, inboxAllowed, domainAllowed, listAllowed, allLists,
} from './keys.js';
import { audit, readAudit } from './audit.js';
import { emit, subscribe, EVENT_TYPES, watcherState } from './bus.js';
import { checkDomain } from './dns.js';
import { paidRaiseProblem, scheduleRaiseProblem } from './guards.js';
import { ConnectError, tablesReady, page, pageOut, since, SETUP_MESSAGE, connectDbConfigured } from './db.js';
import {
  getSending, saveSending, setMaster, inboxSettings, getCreds, saveCreds, publicCreds, mailerConnection, getDnc, changeDnc, onDnc, getGmailAccount, saveGmailAccount,
  getForwarding, saveForwarding, eligibility, todayLimit, zonedNow, masterOn, masterNote, cleanDomains,
} from './sending/settings.js';
import * as store from './sending/store.js';
import { renderEmail } from './sending/render.js';
import { getTracking, verifyTracking, trackingView, trackingBase, wantsTracking, trackingHostFor, domainOfInbox, instanceId } from './sending/tracking.js';
import { tickState } from './sending/tick.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const fail = (status, message, code, extra = {}) => new ConnectError(message, status, code, extra);
const ENGINE_FIELDS = ['required', 'collect', 'grades', 'minFitPoints', 'saveMode', 'enrichOthers', 'target', 'targetMax'];
const SCHEDULE_FIELDS = ['enabled', 'time', 'timezone', 'days', 'allStates', 'states', 'grokMode', 'maxHours', 'maxSpendUsd', 'maxEmailChecks'];
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o && o[k] !== undefined).map((k) => [k, o[k]]));
const LEAD_FIELDS = ['id', 'company', 'domain', 'website', 'grade', 'points', 'type', 'owner_name', 'owner_title', 'owner_email', 'owner_email_status', 'owner_phone', 'owner_linkedin', 'phone', 'email', 'business_email', 'business_phone', 'city', 'state', 'run_name', 'why_fit', 'sales_status', 'sales_note', 'sales_updated_at', 'sales_updated_by', 'first_seen', 'updated_at'];

function sendError(res, e) {
  if (e instanceof InstantlyError) return res.status(502).json({ error: e.message, code: 'instantly' });
  const status = e?.status && e.status >= 400 && e.status < 600 ? e.status : 500;
  const code = e?.code && typeof e.code === 'string' ? e.code : status === 400 ? 'bad_request' : status === 404 ? 'not_found' : 'error';
  if (status >= 500 && code === 'error') console.error('connect api:', e);
  return res.status(status).json({ error: status >= 500 && code === 'error' ? 'Something went wrong on the Lead Gen server.' : String(e.message).slice(0, 400), code, ...(e.need ? { need: e.need } : {}) });
}

// ---------- shared helpers ----------

const leadsCache = new Map(); // ws -> { at, rows, runs }
async function leadRows(ws, force = false) {
  const hit = leadsCache.get(ws);
  if (!force && hit && Date.now() - hit.at < 30000) return hit;
  const [{ leadDb }, sched] = await Promise.all([import('../lender/leadDb.js'), import('../lender/schedule/index.js')]);
  const db = leadDb();
  if (!db.configured) return { configured: false, rows: [], runs: [] };
  const { leads, runs } = await db.list(ws, { schedule: await sched.getSchedule(ws) });
  const v = { configured: true, at: Date.now(), rows: leads || [], runs: runs || [] };
  leadsCache.set(ws, v);
  return v;
}

async function scopedAccounts(req, force = false) {
  const ctx = instantlyFor(req.ws.uuid);
  if (!ctx.configured) return { ctx, configured: false, reason: ctx.reason, accounts: [], fetchedAt: null };
  const data = await instantlyAccounts(ctx, force);
  return { ctx, configured: true, accounts: data.accounts.filter((a) => inboxAllowed(req.key, a.email)), fetchedAt: data.fetchedAt };
}

async function sendingState(req, accounts) {
  const ws = req.ws.uuid;
  const [s, creds, tracking] = await Promise.all([getSending(ws), getCreds(ws), getTracking(ws)]);
  let stats = {};
  if (await tablesReady().catch(() => false)) {
    const now = new Date();
    stats = await store.inboxStats(ws, { today: `${now.toISOString().slice(0, 10)}T00:00:00.000Z`, weekAgo: new Date(now - 7 * 864e5).toISOString() }).catch(() => ({}));
  }
  const emails = [...new Set([...accounts.map((a) => a.email.toLowerCase()), ...Object.keys(s.inboxes).filter((e) => inboxAllowed(req.key, e))])];
  const dnsBy = new Map(await Promise.all([...new Set(emails.map(domainOf))].map(async (d) => [d, await checkDomain(d).catch(() => null)])));
  const inboxes = {};
  for (const email of emails) {
    const set = inboxSettings(s, email);
    const st = stats[email] || {};
    const tr = tracking.domains[domainOf(email)];
    const track = { needed: wantsTracking(set), ok: Boolean(tr?.ok), host: trackingHostFor(domainOf(email)), error: tr?.error || null };
    const el = eligibility({ creds: creds[email], account: accounts.find((a) => a.email.toLowerCase() === email) || null, dns: dnsBy.get(domainOf(email)), safety: s.safety, stats: st, master: masterOn(s, email), masterWhy: masterNote(s, email), tracking: track });
    inboxes[email] = { settings: set, ...el, via: creds[email]?.type || null, tracking: { host: track.host, ok: track.ok, opens: Boolean(set.trackOpens), clicks: Boolean(set.trackClicks) }, sentToday: st.sentToday || 0, todayLimit: todayLimit(set, st.firstDay, zonedNow(new Date(), set.timezone).day) };
  }
  return { s, inboxes };
}

// ---------- Connected-apps API v1 ----------

export function connectApiRouter() {
  const r = express.Router();

  // Auth + rate limit + audit for every call.
  r.use(wrap(async (req, res, next) => {
    const t0 = Date.now();
    const h = String(req.headers.authorization || '');
    const token = h.startsWith('Bearer ') ? h.slice(7).trim() : null;
    const key = token ? await verifyToken(token) : null;
    const path = req.originalUrl.split('?')[0];
    if (!key) {
      audit({ method: req.method, path, status: 401, ip: req.ip, note: token ? 'unknown or revoked key' : 'no key' });
      return res.status(401).json({ error: 'A valid Lead Gen API key is required (Authorization: Bearer lgk_...).', code: 'unauthorized' });
    }
    const wait = rateCheck(key);
    if (wait) {
      audit({ keyId: key.id, keyName: key.name, method: req.method, path, status: 429, ip: req.ip });
      res.set('Retry-After', String(wait));
      return res.status(429).json({ error: `Too many requests for this key. Try again in ${wait} s.`, code: 'rate_limited' });
    }
    req.key = key;
    touchKey(key);
    res.on('close', () => audit({ keyId: key.id, keyName: key.name, workspace: req.wsUuid || null, method: req.method, path, status: res.statusCode, ms: Date.now() - t0, ip: req.ip }));
    next();
  }));

  const need = (perm) => (req, _res, next) => (hasPerm(req.key, perm) ? next() : next(fail(403, `This API key may not do this (needs the "${perm}" permission: ${PERMISSIONS[perm]}).`, 'forbidden', { need: perm })));

  r.get('/me', wrap(async (req, res) => {
    const k = req.key;
    const names = new Map((await col('workspaces').find({}).toArray()).map((w) => [w.uuid, w.name]));
    res.json({
      key: { id: k.id, name: k.name, consumer: k.consumer, prefix: k.prefix, createdAt: k.createdAt, lastUsedAt: publicKey(k).lastUsedAt },
      scopes: { workspaces: k.scopes.workspaces.filter((w) => names.has(w)).map((uuid) => ({ uuid, name: names.get(uuid) })), domains: k.scopes.domains, inboxes: k.scopes.inboxes, lists: k.scopes.lists },
      permissions: Object.fromEntries(PERM_KEYS.map((p) => [p, hasPerm(k, p)])),
      budgetCeilings: k.budgetCeilings || {},
      rateLimitPerMinute: k.rateLimitPerMinute,
      server: { version: 'v1', localSafe: localSafe(), time: new Date().toISOString(), dbSetup: (await tablesReady().catch(() => false)) ? 'ready' : SETUP_MESSAGE },
    });
  }));

  r.get('/workspaces', wrap(async (req, res) => {
    const all = await col('workspaces').find({}).toArray();
    res.json({ workspaces: all.filter((w) => workspaceAllowed(req.key, w.uuid)).map((w) => ({ uuid: w.uuid, name: w.name })) });
  }));

  // Real-time stream (scoped to the key).
  r.get('/events', wrap(async (req, res) => {
    const asked = req.query.workspace ? [String(req.query.workspace)] : req.key.scopes.workspaces;
    const wss = asked.filter((w) => workspaceAllowed(req.key, w));
    if (!wss.length) throw fail(403, 'This workspace is not in the key\'s scopes.', 'out_of_scope');
    req.wsUuid = wss.join(',');
    res.set({ 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.flushHeaders();
    const k = req.key;
    const visible = (e) => {
      const d = e.data || {};
      if (d.email && !inboxAllowed(k, d.email)) return false;
      if (!d.email && d.domain && !domainAllowed(k, d.domain)) return false;
      if (d.runName && !listAllowed(k, d.runName)) return false;
      return true;
    };
    const write = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    write('hello', { workspaces: wss, types: EVENT_TYPES, watcher: watcherState() });
    const off = subscribe(wss, (e) => { if (visible(e)) write(e.type, e); });
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => { clearInterval(ping); off(); });
  }));

  // ---------- per workspace ----------
  const w = express.Router({ mergeParams: true });
  r.use('/workspaces/:ws', wrap(async (req, _res, next) => {
    if (!workspaceAllowed(req.key, req.params.ws)) throw fail(403, 'This workspace is not in the key\'s scopes.', 'out_of_scope');
    const ws = await col('workspaces').findOne({ uuid: req.params.ws });
    if (!ws) throw fail(404, 'Workspace not found.', 'not_found');
    req.ws = ws; req.wsUuid = ws.uuid;
    next();
  }), w);

  w.get('/overview', wrap(async (req, res) => {
    const ws = req.ws.uuid;
    const part = async (fn) => { try { return await fn(); } catch (e) { return e.code === 'needs_db_setup' ? { needsDbSetup: true } : { error: String(e.message).slice(0, 200) }; } };
    const acc = await part(() => scopedAccounts(req));
    const out = { workspace: { uuid: ws, name: req.ws.name }, at: new Date().toISOString() };
    const [inboxes, domains, leads, schedule, campaigns, sending, mailbox] = await Promise.all([
      part(async () => {
        if (acc.error) throw new Error(acc.error);
        if (!acc.configured) return { total: 0, configured: false, reason: acc.reason };
        const { inboxes: sendInfo } = await sendingState(req, acc.accounts);
        const sum = summarizeAccounts(acc.accounts);
        return { total: sum.total, warming: sum.warming, avgScore: sum.avgScore, connected: Object.values(sendInfo).filter((x) => x.connected).length, canSend: Object.values(sendInfo).filter((x) => x.canSend).length };
      }),
      part(async () => {
        const ds = [...new Set([...(acc.accounts || []).map((a) => a.domain), ...req.key.scopes.domains.filter((d) => d !== '*')])];
        const checks = await Promise.all(ds.map((d) => checkDomain(d).catch(() => null)));
        return { total: ds.length, ok: checks.filter((c) => c?.ok).length, problems: checks.filter((c) => !c?.ok).length };
      }),
      part(async () => {
        const v = await leadRows(ws);
        const rows = v.rows.filter((l) => allLists(req.key) || listAllowed(req.key, l.run_name));
        const today = new Date().toISOString().slice(0, 10);
        return { total: rows.length, good: rows.filter((l) => l.grade === 'A').length, other: rows.filter((l) => l.grade !== 'A').length, newToday: rows.filter((l) => String(l.first_seen || '').slice(0, 10) === today).length };
      }),
      part(async () => {
        const v = await (await import('../lender/schedule/index.js')).scheduleView(ws);
        const last = v.days?.[0];
        return { enabled: v.schedule.enabled, running: Boolean(v.running), today: v.today, next: v.next, last: last ? { id: last.id, status: last.status, good: last.totals?.good ?? 0, saved: last.totals?.saved ?? 0 } : null };
      }),
      part(async () => { const list = await store.listCampaigns(ws); return { total: list.length, active: list.filter((c) => c.status === 'active').length, totals: store.sumStats(list) }; }),
      part(async () => {
        const s = await getSending(ws);
        let sentToday = 0;
        if (await tablesReady().catch(() => false)) {
          const st = await store.inboxStats(ws, { today: `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`, weekAgo: new Date(Date.now() - 864e5).toISOString() });
          sentToday = Object.entries(st).filter(([e]) => inboxAllowed(req.key, e)).reduce((t, [, x]) => t + x.sentToday, 0);
        }
        return { enabled: s.master.enabled, domains: s.master.domains, sentToday };
      }),
      part(async () => {
        if (!acc.configured) return { unread: null };
        const quick = new Promise((resolve) => { setTimeout(() => resolve({ unread: null, error: 'Instantly\'s mail API did not answer in time.' }), 8000).unref?.(); });
        return Promise.race([acc.ctx.api.unreadCount().then((x) => ({ unread: Number(x?.count) || 0 })), quick]);
      }),
    ]);
    res.json({ ...out, inboxes, domains, leads, schedule, campaigns, sending, mailbox });
  }));

  // ----- inboxes -----
  w.get('/inboxes', wrap(async (req, res) => {
    const acc = await scopedAccounts(req, req.query.refresh === '1');
    if (!acc.configured) return res.json({ configured: false, reason: acc.reason, accounts: [], summary: summarizeAccounts([]), sending: {} });
    const s = since(req.query.updated_since);
    const { inboxes } = await sendingState(req, acc.accounts);
    res.json({ configured: true, fetchedAt: acc.fetchedAt, accounts: s && acc.fetchedAt <= s ? [] : acc.accounts, summary: summarizeAccounts(acc.accounts), sending: inboxes });
  }));

  const inboxList = async (req, emails) => {
    const acc = await scopedAccounts(req);
    if (!acc.configured) throw fail(503, acc.reason, 'not_configured');
    const mine = new Set(acc.accounts.map((a) => a.email.toLowerCase()));
    const list = [...new Set((Array.isArray(emails) ? emails : [emails]).map((e) => String(e || '').trim().toLowerCase()).filter(Boolean))];
    if (!list.length) throw fail(400, 'Pick at least one inbox.', 'bad_request');
    const out = list.filter((e) => !mine.has(e));
    if (out.length) throw fail(403, `Not an inbox in this key's scopes: ${out.join(', ')}`, 'out_of_scope');
    return { ctx: acc.ctx, list };
  };

  for (const action of ['pause', 'resume']) {
    w.post(`/inboxes/:email/${action}`, need('inboxes'), wrap(async (req, res) => {
      const { ctx, list } = await inboxList(req, req.params.email);
      await (action === 'pause' ? ctx.api.pause(list[0]) : ctx.api.resume(list[0]));
      console.log(`connect: inbox ${action} ${list[0]} by key ${req.key.name}`);
      instantlyChanged(ctx);
      emit(req.ws.uuid, 'inbox.changed', { email: list[0], action });
      res.json({ ok: true, email: list[0], action });
    }));
  }
  w.post('/inboxes/warmup', need('inboxes'), wrap(async (req, res) => {
    const { ctx, list } = await inboxList(req, req.body?.emails);
    const on = req.body?.on !== false;
    await (on ? ctx.api.enableWarmup(list) : ctx.api.disableWarmup(list));
    console.log(`connect: warm-up ${on ? 'ON' : 'OFF'} for ${list.join(', ')} by key ${req.key.name}`);
    instantlyChanged(ctx);
    for (const e of list) emit(req.ws.uuid, 'inbox.changed', { email: e, warmup: on });
    res.json({ ok: true, on, emails: list });
  }));
  w.post('/inboxes/warmup-settings', need('inboxes'), wrap(async (req, res) => {
    const { ctx, list } = await inboxList(req, req.body?.emails);
    const done = [];
    for (const email of list) {
      const { body, errors } = warmupPatch(req.body?.settings || {}, await ctx.api.account(email));
      if (errors.length) throw fail(400, errors.join(' '), 'bad_request');
      await ctx.api.patch(email, body);
      done.push(email);
    }
    console.log(`connect: warm-up settings for ${done.join(', ')} by key ${req.key.name}`);
    instantlyChanged(ctx);
    for (const e of done) emit(req.ws.uuid, 'inbox.changed', { email: e, settings: true });
    res.json({ ok: true, emails: done });
  }));

  // ----- domains -----
  const domainsFor = async (req) => {
    const acc = await scopedAccounts(req).catch(() => ({ accounts: [] }));
    const map = new Map();
    for (const a of acc.accounts) { if (!map.has(a.domain)) map.set(a.domain, []); map.get(a.domain).push(a.email); }
    for (const d of req.key.scopes.domains) if (d !== '*' && !map.has(d)) map.set(d, []);
    return map;
  };
  w.get('/domains', wrap(async (req, res) => {
    const map = await domainsFor(req);
    const domains = await Promise.all([...map.entries()].sort().map(async ([d, inboxes]) => ({ ...(await checkDomain(d)), inboxes })));
    res.json({ domains });
  }));
  w.post('/domains/:domain/recheck', wrap(async (req, res) => {
    const d = String(req.params.domain).toLowerCase();
    if (!domainAllowed(req.key, d)) throw fail(403, 'This domain is not in the key\'s scopes.', 'out_of_scope');
    const map = await domainsFor(req);
    res.json({ ...(await checkDomain(d, { force: true })), inboxes: map.get(d) || [] });
  }));

  // ----- leads engine -----
  w.get('/leads', wrap(async (req, res) => {
    const v = await leadRows(req.ws.uuid, req.query.refresh === '1');
    if (!v.configured) return res.json({ configured: false, total: 0, offset: 0, limit: 0, next: null, leads: [] });
    const s = since(req.query.updated_since);
    const text = String(req.query.q || '').trim().toLowerCase();
    let rows = v.rows.filter((l) => allLists(req.key) || listAllowed(req.key, l.run_name));
    if (req.query.grade === 'A' || req.query.grade === 'B') rows = rows.filter((l) => l.grade === req.query.grade);
    if (s) rows = rows.filter((l) => String(l.updated_at || l.first_seen || '') > s);
    if (text) rows = rows.filter((l) => [l.company, l.domain, l.owner_name, l.city, l.state].some((x) => String(x || '').toLowerCase().includes(text)));
    const status = String(req.query.status || '').trim();
    if (status && status !== 'any') rows = rows.filter((l) => (l.sales_status || 'new') === status);
    const pg = page(req.query);
    const slice = rows.slice(pg.offset, pg.offset + pg.limit).map((l) => pick(l, LEAD_FIELDS));
    res.json({ configured: true, ...pageOut(rows.length, pg, slice.length), leads: slice, statuses: SALES_STATUSES.map(({ value, label }) => ({ value, label })) });
  }));
  // Work a lead from the connected app: sales status and/or note (the same fields as Lead Gen's own Leads page).
  // These are existing lead rows, so a local copy (LOCAL_SAFE=1) never changes them.
  w.patch('/leads/:id', need('leads'), wrap(async (req, res) => {
    const b = req.body || {};
    const patch = {};
    if (b.status !== undefined) {
      if (!SALES_STATUSES.some((s) => s.value === b.status)) throw fail(400, `Unknown sales status. Use one of: ${SALES_STATUSES.map((s) => s.value).join(', ')}.`, 'bad_request');
      patch.status = b.status;
    }
    if (b.note !== undefined) {
      if (b.note !== null && typeof b.note !== 'string') throw fail(400, 'The note must be text (or null to clear it).', 'bad_request');
      patch.note = b.note === null ? null : b.note.slice(0, 4000);
    }
    if (!Object.keys(patch).length) throw fail(400, 'Send a status and/or a note.', 'bad_request');
    const { leadDb } = await import('../lender/leadDb.js');
    const db = leadDb();
    if (!db.configured) throw fail(503, 'Lead Finder DB is not configured.', 'not_configured');
    const lead = await db.get(req.ws.uuid, req.params.id);
    if (!lead || !listAllowed(req.key, lead.run_name)) throw fail(404, 'Lead not found.', 'not_found');
    if (localSafe()) throw fail(403, 'Lead changes are blocked on this local copy (LOCAL_SAFE=1): it reads the real leads but never changes them.', 'local_safe');
    const saved = await db.saveSales(req.ws.uuid, req.params.id, patch, `${req.key.consumer}: ${req.key.name}`.slice(0, 120));
    leadsCache.delete(req.ws.uuid);
    res.json({ saved });
  }));
  w.get('/leads/:id', wrap(async (req, res) => {
    const { leadDb } = await import('../lender/leadDb.js');
    const { withLeadGrade } = await import('../lender/schedule/rules.js');
    const sched = await import('../lender/schedule/index.js');
    const db = leadDb();
    if (!db.configured) throw fail(503, 'Lead Finder DB is not configured.', 'not_configured');
    const lead = await db.get(req.ws.uuid, req.params.id);
    if (!lead || !listAllowed(req.key, lead.run_name)) throw fail(404, 'Lead not found.', 'not_found');
    const [graded] = withLeadGrade([lead], await sched.getSchedule(req.ws.uuid));
    const { data: _d, csv: _c, ...rest } = graded;
    res.json({ lead: rest });
  }));
  w.get('/runs', wrap(async (req, res) => {
    const jobs = (await col('jobs').find({ workspaceUuid: req.ws.uuid, type: 'lender' }).sort({ createdAt: -1 }).limit(500).toArray())
      .filter((j) => allLists(req.key) || listAllowed(req.key, j.options?.name));
    const v = await leadRows(req.ws.uuid).catch(() => ({ runs: [] }));
    const pg = page(req.query);
    const slice = jobs.slice(pg.offset, pg.offset + pg.limit).map((j) => ({ id: j.id, name: j.options?.name || null, status: j.status, stats: j.stats || {}, error: j.error || null, createdBy: j.createdBy || null, createdAt: j.createdAt, finishedAt: j.finishedAt || null }));
    res.json({ ...pageOut(jobs.length, pg, slice.length), jobs: slice, runs: (v.runs || []).filter((x) => allLists(req.key) || listAllowed(req.key, x.name)) });
  }));
  const sched = () => import('../lender/schedule/index.js');
  w.get('/schedule', wrap(async (req, res) => res.json(await (await sched()).scheduleView(req.ws.uuid))));
  const saveScheduleChecked = async (req, patch) => {
    const m = await sched();
    const cur = await m.getSchedule(req.ws.uuid);
    const problem = scheduleRaiseProblem(cur, patch, req.key.budgetCeilings?.schedule);
    if (problem) throw fail(403, problem, 'budget_raise');
    await m.saveSchedule(req.ws.uuid, patch, `api:${req.key.name}`);
    emit(req.ws.uuid, 'settings.changed', { what: 'schedule', by: req.key.name });
  };
  w.put('/schedule', need('rules'), wrap(async (req, res) => {
    await saveScheduleChecked(req, pick(req.body || {}, [...ENGINE_FIELDS, ...SCHEDULE_FIELDS]));
    res.json(await (await sched()).scheduleView(req.ws.uuid));
  }));
  for (const [p, fn] of [['run', 'runNow'], ['stop', 'stopNow']]) {
    w.post(`/schedule/${p}`, need('rules'), wrap(async (req, res) => {
      const m = await sched();
      await m[fn](req.ws.uuid, `api:${req.key.name}`);
      res.json(await m.scheduleView(req.ws.uuid));
    }));
  }

  // ----- rules & settings -----
  const rulesView = async (req) => {
    const [s, p] = await Promise.all([(await sched()).getSchedule(req.ws.uuid), import('../paid/index.js')]);
    const { POINT_KEYS } = await import('../lender/schedule/rules.js');
    const [settings, usage] = await Promise.all([p.getPaidSettings({ fresh: true }), p.paidUsageReport()]);
    const canEdit = hasPerm(req.key, 'rules');
    return {
      engine: pick(s, ENGINE_FIELDS), schedule: pick(s, SCHEDULE_FIELDS), dataPoints: POINT_KEYS,
      paid: {
        providers: p.PROVIDERS, settings,
        usage: { day: usage.day, month: usage.month, providers: Object.fromEntries(Object.entries(usage.providers).map(([id, u]) => [id, { today: u.today, month: u.month }])) },
        keys: { claude: Boolean(process.env.ANTHROPIC_API_KEY), dataforseo: Boolean(process.env.DATAFORSEO_LOGIN && process.env.DATAFORSEO_PASSWORD), millionverifier: Boolean(process.env.MILLIONVERIFIER_API_KEY) },
        raiseCeilings: req.key.budgetCeilings || {}, canEdit,
      },
      canEdit, localSafe: localSafe(),
    };
  };
  w.get('/rules', wrap(async (req, res) => res.json(await rulesView(req))));
  w.put('/rules', need('rules'), wrap(async (req, res) => {
    const patch = { ...pick(req.body?.engine || {}, ENGINE_FIELDS), ...pick(req.body?.schedule || {}, SCHEDULE_FIELDS) };
    if (!Object.keys(patch).length) throw fail(400, 'Nothing to save: send engine and / or schedule settings.', 'bad_request');
    await saveScheduleChecked(req, patch);
    res.json(await rulesView(req));
  }));
  w.put('/paid/:provider', need('rules'), wrap(async (req, res) => {
    const p = await import('../paid/index.js');
    const id = req.params.provider;
    if (!p.PROVIDERS[id]) throw fail(404, 'Unknown provider.', 'not_found');
    const cur = (await p.getPaidSettings({ fresh: true }))[id];
    const patch = pick(req.body || {}, ['enabled', 'dailyLimit', 'monthlyLimit']);
    const problem = paidRaiseProblem(cur, patch, req.key.budgetCeilings?.[id], p.PROVIDERS[id].label);
    if (problem) throw fail(403, problem, 'budget_raise');
    const { updatedBy: _b, updatedAt: _a, ...base } = cur;
    const saved = await p.savePaidSettings(id, { ...base, ...patch }, `api:${req.key.name}`);
    emit(req.ws.uuid, 'settings.changed', { what: `paid:${id}`, by: req.key.name });
    res.json({ settings: saved });
  }));

  // ----- mailbox (read-only, Instantly) -----
  w.get('/mailbox', wrap(async (req, res) => {
    const acc = await scopedAccounts(req);
    if (!acc.configured) return res.json({ configured: false, reason: acc.reason, emails: [], next: null });
    const folder = MAIL_FOLDERS.includes(req.query.folder) ? req.query.folder : 'inbox';
    const mine = acc.accounts.map((a) => a.email.toLowerCase());
    const base = { limit: '50' };
    if (folder === 'inbox') base.email_type = 'received';
    if (folder === 'sent') base.email_type = 'sent';
    if (folder === 'unread') base.is_unread = 'true';
    const text = String(req.query.q || '').trim().slice(0, 200);
    if (text) base.search = text;
    const all = req.key.scopes.inboxes.includes('*') || req.key.scopes.domains.includes('*');
    let inboxes = null; // null = every inbox of the Instantly workspace
    if (req.query.inbox) {
      const e = String(req.query.inbox).toLowerCase();
      if (!mine.includes(e)) throw fail(403, 'This inbox is not in the key\'s scopes.', 'out_of_scope');
      inboxes = [e];
    } else if (!all) inboxes = mine;
    if (inboxes && !inboxes.length) return res.json({ configured: true, folder, account: null, emails: [], next: null });
    // One inbox (or all): Instantly pages it. Several scoped inboxes: one read each, merged newest first (no paging).
    if (!inboxes || inboxes.length === 1) {
      const params = { ...base, ...(inboxes ? { eaccount: inboxes[0] } : {}), ...(req.query.after ? { starting_after: String(req.query.after).slice(0, 200) } : {}) };
      const pg = await acc.ctx.api.emails(params);
      const items = (pg?.items || []).filter((e) => inboxAllowed(req.key, e.eaccount));
      return res.json({ configured: true, folder, account: inboxes?.[0] || null, emails: items.map((e) => shapeMailItem(e, inboxes?.[0] || null)), next: pg?.next_starting_after || null });
    }
    let lastError = null;
    const pages = await Promise.all(inboxes.map((e) => acc.ctx.api.emails({ ...base, eaccount: e }).then((pg) => (pg?.items || []).map((m) => shapeMailItem(m, e))).catch((err) => { lastError = err; return null; })));
    if (lastError && pages.every((p) => p === null)) throw lastError;
    const merged = pages.filter(Boolean).flat().sort((x, y) => String(y.at || '').localeCompare(String(x.at || ''))).slice(0, 50);
    res.json({ configured: true, folder, account: null, emails: merged, next: null });
  }));
  w.get('/mailbox/thread/:threadId', wrap(async (req, res) => {
    const acc = await scopedAccounts(req);
    if (!acc.configured) throw fail(503, acc.reason, 'not_configured');
    const pg = await acc.ctx.api.emails({ thread_id: req.params.threadId, limit: '100' });
    const items = (pg?.items || []).filter((e) => e.thread_id === req.params.threadId && inboxAllowed(req.key, e.eaccount));
    if (!items.length) throw fail(404, 'Thread not found in this key\'s inboxes.', 'not_found');
    const messages = items.map(shapeMailMessage).sort((a, b) => String(a.at).localeCompare(String(b.at)));
    res.json({ threadId: req.params.threadId, subject: messages[0].subject, messages });
  }));
  w.get('/mailbox/unread', wrap(async (req, res) => {
    const ctx = instantlyFor(req.ws.uuid);
    if (!ctx.configured) return res.json({ count: null, configured: false });
    res.json({ count: Number((await ctx.api.unreadCount())?.count) || 0 });
  }));

  // ----- reply forwarding -----
  const ruleVisible = (k) => (rule) => rule.match?.type === 'all' ? (k.scopes.domains.includes('*') || k.scopes.inboxes.includes('*')) : rule.match?.type === 'domain' ? domainAllowed(k, rule.match.value) : inboxAllowed(k, rule.match?.value);
  w.get('/forwarding', wrap(async (req, res) => {
    const f = await getForwarding(req.ws.uuid);
    res.json({ ...f, rules: f.rules.filter(ruleVisible(req.key)) });
  }));
  w.put('/forwarding', need('inboxes'), wrap(async (req, res) => {
    const f = await saveForwarding(req.ws.uuid, req.body?.rules, { by: `api:${req.key.name}`, visible: ruleVisible(req.key) });
    emit(req.ws.uuid, 'settings.changed', { what: 'forwarding', by: req.key.name });
    res.json({ ...f, rules: f.rules.filter(ruleVisible(req.key)) });
  }));

  // ----- sending system -----
  const sendingView = async (req) => {
    const acc = await scopedAccounts(req).catch(() => ({ accounts: [] }));
    const { s, inboxes } = await sendingState(req, acc.accounts);
    const dnc = await getDnc(req.ws.uuid);
    return { master: s.master, safety: s.safety, defaults: s.defaults, inboxes, dncCount: dnc.length, tick: tickState(), testRecipients: s.testRecipients, updatedAt: s.updatedAt, updatedBy: s.updatedBy };
  };
  w.get('/sending', wrap(async (req, res) => res.json(await sendingView(req))));
  w.put('/sending', need('campaigns'), wrap(async (req, res) => {
    const b = req.body || {};
    if (b.master !== undefined) throw fail(400, 'The master Sending switch has its own call (PUT /sending/master, needs the send permission).', 'bad_request');
    if (b.testRecipients !== undefined && !hasPerm(req.key, 'send')) throw fail(403, 'Test recipients need the "send" permission.', 'forbidden', { need: 'send' });
    await saveSending(req.ws.uuid, pick(b, ['safety', 'defaults', 'inboxes', 'testRecipients']), { by: `api:${req.key.name}`, allowedInbox: (e) => inboxAllowed(req.key, e) });
    emit(req.ws.uuid, 'settings.changed', { what: 'sending', by: req.key.name });
    res.json(await sendingView(req));
  }));
  w.put('/sending/master', need('send'), wrap(async (req, res) => {
    if (typeof req.body?.enabled !== 'boolean') throw fail(400, 'Send { "enabled": true | false }.', 'bad_request');
    if (req.body.enabled && localSafe()) throw fail(403, 'Sending can not be switched on on this local copy (LOCAL_SAFE=1).', 'local_safe');
    // A key limited to some domains or inboxes switches only its own domains; "domains" picks some of them.
    const whole = req.key.scopes.domains.includes('*') || req.key.scopes.inboxes.includes('*');
    let domains;
    if (req.body.domains !== undefined) {
      domains = cleanDomains(req.body.domains);
      if (!domains) throw fail(400, 'Send "domains" as a list of domains, like ["holacasalibre.com"].', 'bad_request');
      if (domains.some((d) => !domainAllowed(req.key, d))) throw fail(403, 'This key may not switch sending for one of these domains.', 'out_of_scope');
    } else if (!whole) {
      domains = cleanDomains([...req.key.scopes.domains, ...req.key.scopes.inboxes.map((e) => e.split('@')[1])]);
    }
    await setMaster(req.ws.uuid, req.body.enabled, `api:${req.key.name}`, { domains: domains || undefined });
    console.log(`connect: master Sending ${req.body.enabled ? 'ON' : 'OFF'} for ${req.ws.uuid}${domains ? ` (${domains.join(', ')})` : ''} by key ${req.key.name}`);
    emit(req.ws.uuid, 'settings.changed', { what: 'sending.master', enabled: req.body.enabled, by: req.key.name });
    res.json(await sendingView(req));
  }));
  w.post('/sending/test', need('send'), wrap(async (req, res) => {
    const inbox = String(req.body?.inbox || '').trim().toLowerCase();
    const to = String(req.body?.to || '').trim().toLowerCase();
    if (!inboxAllowed(req.key, inbox)) throw fail(403, 'This inbox is not in the key\'s scopes.', 'out_of_scope');
    const s = await getSending(req.ws.uuid);
    if (!s.testRecipients.includes(to)) throw fail(400, `Test sends go only to the test recipients set in Lead Gen: ${s.testRecipients.join(', ')}.`, 'bad_request');
    const conn = mailerConnection((await getCreds(req.ws.uuid))[inbox]);
    if (!conn) throw fail(409, 'Not connected: this inbox has no sending login yet.', 'not_connected');
    const set = inboxSettings(s, inbox);
    // { "track": true }: the test is tracked like a campaign email (needs the domain's working tracking address);
    // its opens/clicks show on the test's send log row and never count in campaign stats.
    const track = req.body?.track === true;
    const logId = (await import('node:crypto')).randomUUID();
    let base = null;
    if (track) {
      const t = await verifyTracking(req.ws.uuid, [domainOfInbox(inbox)]);
      base = trackingBase(t, inbox);
      if (!base) throw fail(409, `Tracking address ${trackingHostFor(domainOfInbox(inbox))} is not working yet: ${t.domains[domainOfInbox(inbox)]?.error || 'not checked'}`, 'tracking_not_ready');
    }
    // design / button / recipient: preview a campaign step exactly as a lead would get it ({ design: 'casa-libre', button: { word, fill } }).
    const tr = req.body?.recipient && typeof req.body.recipient === 'object' ? req.body.recipient : {};
    const testStep = { subject: req.body?.subject || 'Test from Lead Gen', body: req.body?.body || `This is a test email from ${inbox}, sent by the Lead Gen sending system.`, ...(req.body?.design === 'casa-libre' ? { design: 'casa-libre', button: req.body?.button || null } : {}) };
    const msg = renderEmail(testStep, { name: String(tr.name || 'Test').slice(0, 120), company: String(tr.company || '').slice(0, 120), city: String(tr.city || '').slice(0, 120) }, track ? { ...set, trackOpens: true, trackClicks: true } : { ...set, trackOpens: false, trackClicks: false }, { base, id: logId }, { from: inbox });
    const { sendMail } = await import('../mailer/index.js');
    const r2 = await sendMail(conn, { from: inbox, fromName: set.senderName || undefined, to: [to], subject: msg.subject, text: msg.text, html: msg.html });
    if (await tablesReady().catch(() => false)) await store.insertLog({ id: logId, workspace_uuid: req.ws.uuid, recipient: to, inbox, subject: msg.subject, status: 'test', test: true, message_id: r2?.id || null, sent_at: new Date().toISOString() });
    emit(req.ws.uuid, 'send.result', { email: inbox, recipient: to, status: 'test' });
    res.json({ ok: true, id: r2?.id || null, via: r2?.via || null, logId, tracked: Boolean(base) });
  }));

  // ----- tracking addresses (track.<domain>, one per sending domain) -----
  const sendingDomains = async (req) => {
    const [s, creds] = await Promise.all([getSending(req.ws.uuid), getCreds(req.ws.uuid)]);
    return [...new Set([...Object.keys(creds), ...Object.keys(s.inboxes)].filter((e) => inboxAllowed(req.key, e)).map(domainOfInbox).filter(Boolean))].sort();
  };
  w.get('/tracking', wrap(async (req, res) => {
    const [domains, t] = await Promise.all([sendingDomains(req), getTracking(req.ws.uuid)]);
    res.json({ domains: domains.map((d) => trackingView(d, t.domains[d])) });
  }));
  w.post('/tracking/check', need('campaigns'), wrap(async (req, res) => {
    const domains = await sendingDomains(req);
    const t = await verifyTracking(req.ws.uuid, domains, { force: true, by: `api:${req.key.name}` });
    res.json({ domains: domains.map((d) => trackingView(d, t.domains[d])) });
  }));

  // ----- do-not-contact -----
  w.get('/dnc', wrap(async (req, res) => {
    const text = String(req.query.q || '').trim().toLowerCase();
    const all = (await getDnc(req.ws.uuid)).filter((x) => !text || x.value.includes(text)).reverse();
    const pg = page(req.query, { def: 100, max: 500 });
    const entries = all.slice(pg.offset, pg.offset + pg.limit);
    res.json({ ...pageOut(all.length, pg, entries.length), entries });
  }));
  w.post('/dnc', need('campaigns'), wrap(async (req, res) => {
    const list = (v) => (Array.isArray(v) ? v : v ? [v] : []);
    const out = await changeDnc(req.ws.uuid, { add: list(req.body?.add), remove: list(req.body?.remove), reason: req.body?.reason }, `api:${req.key.name}`);
    emit(req.ws.uuid, 'settings.changed', { what: 'dnc', by: req.key.name });
    res.json(out);
  }));

  // ----- campaigns -----
  const allowedInbox = (req) => (e) => inboxAllowed(req.key, e);
  const campaignVisible = (req) => (c) => (c.inboxes || []).every((e) => inboxAllowed(req.key, e));
  const loadCampaign = async (req) => {
    const c = await store.getCampaign(req.ws.uuid, req.params.id);
    if (!c || !campaignVisible(req)(c)) throw fail(404, 'Campaign not found.', 'not_found');
    return c;
  };
  w.get('/campaigns', wrap(async (req, res) => res.json({ campaigns: (await store.listCampaigns(req.ws.uuid, { updatedSince: req.query.updated_since })).filter(campaignVisible(req)) })));
  w.post('/campaigns', need('campaigns'), wrap(async (req, res) => {
    const c = await store.createCampaign(req.ws.uuid, req.body || {}, { by: `api:${req.key.name}`, allowedInbox: allowedInbox(req) });
    emit(req.ws.uuid, 'campaign.updated', { id: c.id, status: c.status });
    res.status(201).json(c);
  }));
  w.get('/campaigns/:id', wrap(async (req, res) => res.json(await loadCampaign(req))));
  w.patch('/campaigns/:id', need('campaigns'), wrap(async (req, res) => {
    await loadCampaign(req);
    const c = await store.updateCampaign(req.ws.uuid, req.params.id, req.body || {}, { allowedInbox: allowedInbox(req) });
    emit(req.ws.uuid, 'campaign.updated', { id: c.id, status: c.status });
    res.json(c);
  }));
  for (const [p, status] of [['start', 'active'], ['pause', 'paused']]) {
    w.post(`/campaigns/:id/${p}`, need('campaigns'), wrap(async (req, res) => {
      await loadCampaign(req);
      const c = await store.setCampaignStatus(req.ws.uuid, req.params.id, status);
      emit(req.ws.uuid, 'campaign.updated', { id: c.id, status: c.status });
      res.json(c);
    }));
  }
  w.post('/campaigns/:id/audience', need('campaigns'), wrap(async (req, res) => {
    await loadCampaign(req);
    const [dnc, s] = await Promise.all([getDnc(req.ws.uuid), getSending(req.ws.uuid)]);
    const out = await store.addAudience(req.ws.uuid, req.params.id, req.body?.recipients, { mode: req.body?.mode === 'replace' ? 'replace' : 'append', isDnc: (e) => onDnc(dnc, e), oneCampaignPerPerson: s.safety.oneCampaignPerPerson });
    emit(req.ws.uuid, 'campaign.updated', { id: req.params.id, audience: out.total });
    res.json(out);
  }));
  w.get('/campaigns/:id/recipients', wrap(async (req, res) => { await loadCampaign(req); res.json(await store.listRecipients(req.ws.uuid, req.params.id, req.query)); }));
  w.get('/send-log', wrap(async (req, res) => res.json(await store.listSendLog(req.ws.uuid, req.query, { allowedInbox: allowedInbox(req) }))));

  r.use((_req, res) => res.status(404).json({ error: 'Not found.', code: 'not_found' }));
  // eslint-disable-next-line no-unused-vars
  r.use((err, _req, res, _next) => sendError(res, err));
  return r;
}

// ---------- open / click tracking (public; the id is a random send log id) ----------

const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
export function trackingRouter() {
  const r = express.Router();
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  // First open / first click only (unique rates). A click also counts as an open (images may be blocked).
  // Test sends are marked too; campaign stats skip them. The log row is written right after Google accepts the
  // email, so an instant open can come first: look once more after 5 s.
  const mark = async (id, field, status) => {
    if (!/^[0-9a-f-]{36}$/.test(id) || !(await tablesReady().catch(() => false))) return null;
    let log = await store.getLog(id).catch(() => null);
    if (!log) { await sleep(5000); log = await store.getLog(id).catch(() => null); }
    if (!log) return null;
    const set = {};
    if (!log[field]) set[field] = new Date().toISOString();
    if (field === 'clicked_at' && !log.opened_at) set.opened_at = set[field];
    if (!Object.keys(set).length) return log;
    const keep = log.test || ['replied', 'bounced'].includes(log.status) || (status === 'opened' && log.status === 'clicked');
    await store.patchLog(id, { ...set, ...(keep ? {} : { status }) }).catch(() => {});
    if (!log[field]) emit(log.workspace_uuid, 'send.result', { id, email: log.inbox, recipient: log.recipient, status, campaignId: log.campaign_id, test: Boolean(log.test) });
    return log;
  };
  // A tracking address proves it reaches this server (see sending/tracking.js).
  r.get('/ping', (_req, res) => res.set('cache-control', 'no-store').json({ ok: true, app: 'lead-gen-tracking', id: instanceId() }));
  r.get('/o/:id.gif', wrap(async (req, res) => {
    if (req.method === 'GET') mark(req.params.id, 'opened_at', 'opened').catch(() => {});
    res.set({ 'content-type': 'image/gif', 'cache-control': 'no-store, no-cache, must-revalidate, max-age=0', pragma: 'no-cache' }).send(GIF);
  }));
  r.get('/c/:id', wrap(async (req, res) => {
    const u = String(req.query.u || '');
    if (!/^https?:\/\//i.test(u)) return res.status(400).send('Bad link');
    if (req.method === 'GET') mark(req.params.id, 'clicked_at', 'clicked').catch(() => {});
    res.set('cache-control', 'no-store').redirect(302, u);
  }));
  return r;
}

// ---------- owner's management in Lead Gen: /api/workspaces/:uuid/connect/... ----------

export function connectOwnerRouter() {
  const r = express.Router({ mergeParams: true });
  const grantable = async (req) => (req.who.kind === 'admin' ? (await col('workspaces').find({}).toArray()).map((w) => w.uuid) : [req.workspace.uuid]);
  const own = async (req) => {
    const k = await getKey(req.params.id);
    if (!k || !(k.createdIn === req.workspace.uuid || k.scopes?.workspaces?.includes(req.workspace.uuid))) throw fail(404, 'Key not found.', 'not_found');
    return k;
  };
  const err = (res, e) => res.status(e.status || 500).json({ error: String(e.message).slice(0, 300), code: e.code || undefined });

  r.get('/keys', wrap(async (req, res) => {
    try {
      res.json({ keys: await listKeys(req.workspace.uuid), permissions: PERMISSIONS, consumers: CONSUMERS, grantable: req.who.kind === 'admin' ? (await col('workspaces').find({}).toArray()).map((w) => ({ uuid: w.uuid, name: w.name })) : [{ uuid: req.workspace.uuid, name: req.workspace.name }], dbSetup: (await tablesReady().catch(() => false)) ? 'ready' : SETUP_MESSAGE, dbConfigured: connectDbConfigured(), localSafe: localSafe() });
    } catch (e) { err(res, e); }
  }));
  r.post('/keys', requireOwner, wrap(async (req, res) => {
    try {
      const { value, errors } = cleanKeyInput(req.body || {}, { workspaces: await grantable(req) });
      if (errors.length) return res.status(400).json({ error: errors.join(' ') });
      const out = await createKey(value, { by: req.who.email || 'admin', workspaceUuid: req.workspace.uuid });
      console.log(`connect: key ${out.key.prefix} "${value.name}" created by ${req.who.email}`);
      res.status(201).json(out); // { key, token } - the token is shown once
    } catch (e) { err(res, e); }
  }));
  r.patch('/keys/:id', requireOwner, wrap(async (req, res) => {
    try {
      const k = await own(req);
      if (k.revokedAt) return res.status(400).json({ error: 'This key is revoked. Create a new one.' });
      const { value, errors } = cleanKeyInput(req.body || {}, { workspaces: await grantable(req), current: k });
      if (errors.length) return res.status(400).json({ error: errors.join(' ') });
      res.json({ key: await updateKey(k.id, value, { by: req.who.email || 'admin' }) });
    } catch (e) { err(res, e); }
  }));
  r.delete('/keys/:id', requireOwner, wrap(async (req, res) => {
    try { const k = await own(req); res.json({ key: await revokeKey(k.id, { by: req.who.email || 'admin' }) }); } catch (e) { err(res, e); }
  }));
  r.get('/audit', wrap(async (req, res) => {
    try { res.json(await readAudit({ keyId: req.query.key || null, workspace: null, limit: req.query.limit, offset: req.query.offset })); } catch (e) { err(res, e); }
  }));

  // Sending logins per inbox (owner only; secrets never come back) and the master switch.
  r.get('/sending', wrap(async (req, res) => {
    try {
      const s = await getSending(req.workspace.uuid);
      res.json({ master: s.master, testRecipients: s.testRecipients, creds: publicCreds(await getCreds(req.workspace.uuid)), gmail: publicServiceAccount(await getGmailAccount(req.workspace.uuid)), tick: tickState(), dbSetup: (await tablesReady().catch(() => false)) ? 'ready' : SETUP_MESSAGE });
    } catch (e) { err(res, e); }
  }));
  r.put('/sending/creds/:email', requireOwner, wrap(async (req, res) => {
    try { res.json({ creds: await saveCreds(req.workspace.uuid, req.params.email, req.body?.remove ? null : req.body || {}, req.who.email || 'admin') }); } catch (e) { err(res, e); }
  }));
  // Send through Gmail (Gmail API): the workspace's Google service account. The key is stored encrypted and never
  // shown again; "check" asks Google for a send token as one inbox (proves domain-wide delegation) and sends nothing.
  r.get('/sending/gmail', wrap(async (req, res) => { try { res.json({ gmail: publicServiceAccount(await getGmailAccount(req.workspace.uuid)) }); } catch (e) { err(res, e); } }));
  r.put('/sending/gmail', requireOwner, wrap(async (req, res) => {
    try { res.json({ gmail: await saveGmailAccount(req.workspace.uuid, req.body?.serviceAccount ?? req.body, req.who.email || 'admin') }); } catch (e) { err(res, e); }
  }));
  r.delete('/sending/gmail', requireOwner, wrap(async (req, res) => {
    try {
      const creds = await getCreds(req.workspace.uuid);
      const using = Object.entries(creds).filter(([, v]) => v?.type === 'gmail').map(([e]) => e);
      if (using.length) return res.status(409).json({ error: `These inboxes still send through Gmail: ${using.join(', ')}. Switch them to another login first.` });
      await saveGmailAccount(req.workspace.uuid, null, req.who.email || 'admin');
      res.json({ gmail: null });
    } catch (e) { err(res, e); }
  }));
  r.post('/sending/gmail/check', requireOwner, wrap(async (req, res) => {
    try {
      const sa = await getGmailAccount(req.workspace.uuid);
      if (!sa) return res.status(400).json({ error: 'No Google service account saved yet.' });
      const inboxes = (Array.isArray(req.body?.inboxes) ? req.body.inboxes : [req.body?.inbox]).map((x) => String(x || '').trim().toLowerCase()).filter(Boolean).slice(0, 50);
      if (!inboxes.length) return res.status(400).json({ error: 'Send { "inbox": "name@domain" } or { "inboxes": [...] }.' });
      const results = [];
      for (const inbox of inboxes) {
        try { await gmailAccessToken(sa, inbox); results.push({ inbox, ok: true }); } catch (e) { results.push({ inbox, ok: false, error: e.message }); }
      }
      res.json({ results });
    } catch (e) { err(res, e); }
  }));
  // Tracking addresses (track.<domain>) of the workspace's sending domains, with the DNS record to add.
  const ownerDomains = async (ws) => { const [s, c] = await Promise.all([getSending(ws), getCreds(ws)]); return [...new Set([...Object.keys(c), ...Object.keys(s.inboxes)].map(domainOfInbox).filter(Boolean))].sort(); };
  r.get('/tracking', wrap(async (req, res) => {
    try { const [d, t] = await Promise.all([ownerDomains(req.workspace.uuid), getTracking(req.workspace.uuid)]); res.json({ domains: d.map((x) => trackingView(x, t.domains[x])) }); } catch (e) { err(res, e); }
  }));
  r.post('/tracking/check', wrap(async (req, res) => {
    try { const d = await ownerDomains(req.workspace.uuid); const t = await verifyTracking(req.workspace.uuid, d, { force: true, by: req.who.email || 'admin' }); res.json({ domains: d.map((x) => trackingView(x, t.domains[x])) }); } catch (e) { err(res, e); }
  }));
  // Results: the real campaigns sent by our sender with opens, clicks, replies and their rates (tests not counted),
  // and every sent email (tests included and marked). Read only.
  r.get('/results', wrap(async (req, res) => {
    try {
      if (!(await tablesReady().catch(() => false))) return res.json({ campaigns: [], totals: store.sumStats([]), dbSetup: SETUP_MESSAGE });
      const campaigns = await store.listCampaigns(req.workspace.uuid);
      res.json({ campaigns, totals: store.sumStats(campaigns), dbSetup: 'ready' });
    } catch (e) { err(res, e); }
  }));
  r.get('/results/sent', wrap(async (req, res) => {
    try {
      if (!(await tablesReady().catch(() => false))) return res.json({ entries: [], total: 0, dbSetup: SETUP_MESSAGE });
      const [log, campaigns] = await Promise.all([store.listSendLog(req.workspace.uuid, req.query || {}), store.listCampaigns(req.workspace.uuid)]);
      const names = new Map(campaigns.map((c) => [c.id, c.name]));
      res.json({ ...log, entries: log.entries.map((e) => ({ ...e, campaignName: e.campaignId ? names.get(e.campaignId) || null : null })), dbSetup: 'ready' });
    } catch (e) { err(res, e); }
  }));
  r.put('/sending/master', requireOwner, wrap(async (req, res) => {
    try {
      if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'Send { "enabled": true | false }.' });
      if (req.body.enabled && localSafe()) return res.status(403).json({ error: 'Sending can not be switched on on this local copy (LOCAL_SAFE=1).', code: 'local_safe' });
      let domains;
      if (req.body.domains !== undefined && !(domains = cleanDomains(req.body.domains))) return res.status(400).json({ error: 'Send "domains" as a list of domains, like ["holacasalibre.com"].' });
      const s = await setMaster(req.workspace.uuid, req.body.enabled, req.who.email || 'admin', { domains });
      emit(req.workspace.uuid, 'settings.changed', { what: 'sending.master', enabled: req.body.enabled, by: req.who.email });
      res.json({ master: s.master });
    } catch (e) { err(res, e); }
  }));
  r.put('/sending/test-recipients', requireOwner, wrap(async (req, res) => {
    try { const s = await saveSending(req.workspace.uuid, { testRecipients: req.body?.testRecipients || [] }, { by: req.who.email || 'admin' }); res.json({ testRecipients: s.testRecipients }); } catch (e) { err(res, e); }
  }));
  return r;
}
