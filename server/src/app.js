import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import { config, capabilities } from './config.js';
import { col, jobsRepo, leadsRepo, usageRepo } from './db.js';
import {
  checkPassword, decrypt, encrypt, generatePassword, hashPassword, normalizeEmail, requireAdmin, requireOwner,
  requireWorkspace, signToken, currentUser,
} from './auth.js';
import { cancelJob, cancelWorkspaceJobs, createJob, createLenderJob, createReenrichJob, DEFAULT_OPTIONS, LENDER_DEFAULTS, lenderJobInput, queuePosition, recentLogs, subscribe, withReenrichState } from './jobs.js';
import { slimLead } from './business/engine.js';
import { llmState } from './enrich/people.js';
import { freeSearchAvailable } from './searchHelper.js';
import { toCsv } from './csv.js';
import { instantlyRouter } from './instantly/routes.js';
import { connectApiRouter, connectOwnerRouter, trackingRouter } from './connect/routes.js';
import { isTrackingHost } from './connect/sending/tracking.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const caps = () => capabilities({ llmDisabledReason: llmState.disabledReason, freeSearch: freeSearchAvailable() });
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const slug = (s) => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'workspace';

// Daily lead quota: 1..100,000, or 0 = no limit ("unlimited" is accepted too). null = invalid.
function quotaClamp(v) {
  if (v === 'unlimited' || v === null) return 0;
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 0 && n <= 100000 ? n : null;
}
const QUOTA_ERROR = 'Daily lead quota must be a whole number from 1 to 100,000, or 0 for no limit.';

/**
 * Create one workspace from SEED_WORKSPACE_* settings on start (only if that uuid doesn't exist yet; never changes
 * an existing workspace or user). The owner login is stored like a generated one, so the admin portal can show it.
 */
export async function seedWorkspace(env = process.env) {
  const uuid = String(env.SEED_WORKSPACE_UUID || '').trim().toLowerCase();
  if (!uuid) return null;
  if (!/^[0-9a-f-]{36}$/.test(uuid)) { console.warn('SEED_WORKSPACE_UUID must be a uuid'); return null; }
  const name = String(env.SEED_WORKSPACE_NAME || 'Workspace').trim().slice(0, 80);
  const email = normalizeEmail(env.SEED_WORKSPACE_EMAIL);
  const password = String(env.SEED_WORKSPACE_PASSWORD || '');
  const now = new Date().toISOString();
  let created = false;
  let ws = await col('workspaces').findOne({ uuid });
  if (!ws) {
    const dailyQuota = quotaClamp(env.SEED_WORKSPACE_DAILY_QUOTA ?? config.defaultDailyQuota) ?? config.defaultDailyQuota;
    await col('workspaces').insertOne({ uuid, name, dailyQuota, createdAt: now, updatedAt: now });
    ws = { uuid, name };
    created = true;
    console.log(`Created workspace "${name}" (${uuid})`);
  }
  // The owner login is added when missing (also for a workspace that already exists); existing users are never changed.
  let ownerAdded = false;
  if (email && password.length >= 8) {
    const existing = await col('users').findOne({ email });
    if (existing) { if (existing.workspaceUuid !== uuid) console.warn(`seed workspace: ${email} already belongs to another workspace; no owner login added`); }
    else {
      await col('users').insertOne({
        id: crypto.randomUUID(), workspaceUuid: uuid, email, name: `${ws.name || name} admin`, role: 'owner', generated: true,
        passwordHash: await hashPassword(password), passwordEnc: encrypt(password), createdAt: now,
      });
      ownerAdded = true;
      console.log(`Added owner login ${email} to workspace ${uuid}`);
    }
  } else if (created) console.warn('seed workspace: SEED_WORKSPACE_EMAIL / SEED_WORKSPACE_PASSWORD (8+ characters) missing; no owner login added');
  return { uuid, created, ownerAdded };
}

/** Create the super admin from ADMIN_EMAIL / ADMIN_PASSWORD (the env is the source of truth). */
export async function seedAdmin() {
  if (!config.adminEmail || !config.adminPassword) return;
  const email = normalizeEmail(config.adminEmail);
  const existing = await col('admins').findOne({ email });
  if (existing && (await checkPassword(config.adminPassword, existing.passwordHash))) return;
  await col('admins').updateOne({ email }, { $set: { email, passwordHash: await hashPassword(config.adminPassword) }, $setOnInsert: { createdAt: new Date().toISOString() } }, { upsert: true });
}

async function workspaceSummary(ws, { withCredentials } = {}) {
  const [usedToday, users, jobs, leads, owner] = await Promise.all([
    usageRepo.today(ws.uuid),
    col('users').countDocuments({ workspaceUuid: ws.uuid }),
    col('jobs').countDocuments({ workspaceUuid: ws.uuid }),
    col('leads').countDocuments({ workspaceUuid: ws.uuid }),
    withCredentials ? col('users').findOne({ workspaceUuid: ws.uuid, role: 'owner', generated: true }) : null,
  ]);
  return {
    uuid: ws.uuid, name: ws.name, dailyQuota: ws.dailyQuota, createdAt: ws.createdAt, updatedAt: ws.updatedAt || null,
    usedToday, users, jobs, leads,
    ...(withCredentials ? { credentials: owner ? { email: owner.email, password: decrypt(owner.passwordEnc) } : null } : {}),
  };
}

/** Copy a lender run's lenders to the Lead Finder DB for the run's workspace (no-op when the DB isn't configured). */
async function syncLenderRun(job, { throwOnError = false } = {}) {
  const { leadDb } = await import('./lender/leadDb.js');
  const db = leadDb();
  if (!db.configured) { if (throwOnError) throw Object.assign(new Error('Lead Finder DB is not configured'), { status: 503 }); return { lenders: 0, skipped: true }; }
  try { return await db.syncRun({ runDir: job.runDir, workspaceUuid: job.workspaceUuid, jobId: job.id, goodOnly: job.options?.scheduled?.goodOnly || null }); } catch (e) {
    if (throwOnError) throw e;
    console.warn(`[leadDb] sync ${job.id}: ${e.message}`);
    return { lenders: 0, error: e.message };
  }
}

const userOut = (u) => ({ id: u.id, email: u.email, name: u.name || null, role: u.role, generated: Boolean(u.generated), createdAt: u.createdAt });

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  // Tracking addresses (track.<sending domain>, see connect/sending/tracking.js) answer only the tracking paths;
  // anything else there goes to the company's own site, so the Lead Gen app is never shown on a customer domain.
  app.use((req, res, next) => {
    const host = String(req.hostname || '').toLowerCase();
    if (!isTrackingHost(host) || req.path.startsWith('/t/') || req.path.startsWith('/api/connect/t/')) return next();
    res.redirect(302, `https://${host.slice(host.indexOf('.') + 1)}/`);
  });
  // Grok bot report for a lender run (public; auth = the run's one-time token, checked against its hash).
  // Registered before the 1 MB JSON parser: reports can be bigger.
  app.post('/api/lender/grok-report', express.json({ limit: '3mb' }), wrap(async (req, res) => {
    const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (!bearer) return res.status(401).json({ error: 'missing token' });
    // Discovery runs ("find new lenders") are kept in the DB (app_jobs, type grok_discovery); checks in run files.
    const disc = await import('./lender/grokDiscovery.js');
    if (await disc.findDiscoveryRun(req.body?.runId)) {
      try { return res.json(await disc.receiveGrokDiscoveryReport(req.body, bearer)); } catch (e) {
        return res.status(e?.status || 500).json({ error: String(e?.message || e).slice(0, 200) });
      }
    }
    const { receiveGrokReport, runDirForGrokRun } = await import('./lender/grok.js');
    try {
      const out = await receiveGrokReport(req.body, bearer);
      if (!out?.already) {
        // Best effort: the report is saved in the run files either way.
        try {
          const runDir = runDirForGrokRun(req.body?.runId);
          const job = runDir ? await col('jobs').findOne({ runDir, type: 'lender' }) : null;
          if (job) await syncLenderRun(job);
        } catch (e) { console.warn(`[leadDb] grok report sync: ${e.message}`); }
      }
      res.json(out);
    } catch (e) {
      res.status(e?.status || 500).json({ error: String(e?.message || e).slice(0, 200) });
    }
  }));

  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => res.json({ ok: true }));

  // ---------- auth ----------

  const attempts = new Map(); // ip -> { n, until }
  app.post('/api/auth/login', wrap(async (req, res) => {
    const ip = req.ip;
    const a = attempts.get(ip);
    if (a && a.until > Date.now()) return res.status(429).json({ error: 'Too many attempts. Wait a minute and try again.' });
    const email = normalizeEmail(req.body?.email);
    const password = String(req.body?.password || '');
    const fail = () => {
      const n = (attempts.get(ip)?.n || 0) + 1;
      attempts.set(ip, { n, until: n >= 8 ? Date.now() + 60000 : 0 });
      return res.status(401).json({ error: 'Wrong email or password.' });
    };
    if (req.body?.kind === 'admin') {
      const admin = await col('admins').findOne({ email });
      if (!admin || !(await checkPassword(password, admin.passwordHash))) return fail();
      attempts.delete(ip);
      return res.json({ token: signToken({ kind: 'admin', email: admin.email }), kind: 'admin', email: admin.email });
    }
    const user = await col('users').findOne({ email });
    if (!user || !(await checkPassword(password, user.passwordHash))) return fail();
    attempts.delete(ip);
    return res.json({ token: signToken({ kind: 'user', sub: user.id }), kind: 'user', email: user.email, role: user.role, workspaceUuid: user.workspaceUuid });
  }));

  app.get('/api/auth/me', wrap(async (req, res) => {
    const who = await currentUser(req);
    if (!who) return res.status(401).json({ error: 'Login required' });
    res.json(who);
  }));

  // ---------- admin portal ----------

  const paidApisGet = wrap(async (_req, res) => {
    const p = await import('./paid/index.js');
    const [settings, usage] = await Promise.all([p.getPaidSettings({ fresh: true }), p.paidUsageReport()]);
    res.json({
      providers: p.PROVIDERS, defaults: p.DEFAULT_SETTINGS, settings, usage,
      keys: { claude: Boolean(config.anthropicKey), dataforseo: Boolean(process.env.DATAFORSEO_LOGIN && process.env.DATAFORSEO_PASSWORD), millionverifier: Boolean(process.env.MILLIONVERIFIER_API_KEY) },
      db: { configured: p.paidDbConfigured(), error: p.paidDbError() },
      timeZone: process.env.QUOTA_TIME_ZONE || 'Europe/Berlin',
    });
  });
  const paidApisPut = wrap(async (req, res) => {
    const p = await import('./paid/index.js');
    if (!p.PROVIDERS[req.params.provider]) return res.status(404).json({ error: 'Unknown provider' });
    try {
      const saved = await p.savePaidSettings(req.params.provider, req.body || {}, req.who?.email || 'admin');
      res.json({ settings: saved });
    } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  });

  const admin = express.Router();
  admin.use(requireAdmin);

  admin.get('/system', (_req, res) => res.json({ capabilities: caps(), quotaTimeZone: config.quotaTimeZone }));

  // Paid APIs: daily / monthly limits per provider, the "good lead" rules, and what was spent (src/paid).
  // Shown in the admin portal and in each workspace under Settings (members read, owners and super admins edit).
  admin.get('/paid-apis', paidApisGet);
  // The IP this server sends from (for the Google Workspace SMTP relay allow-list). Asks two public echo services.
  admin.get('/egress-ip', wrap(async (_req, res) => {
    const ask = async (url, pick) => { try { const r = await fetch(url, { signal: AbortSignal.timeout(8000) }); return pick(await r.text()); } catch (e) { return `error: ${e.message}`; } };
    res.json({
      ipify: await ask('https://api.ipify.org?format=json', (t) => JSON.parse(t).ip),
      icanhazip: await ask('https://ipv4.icanhazip.com', (t) => t.trim()),
    });
  }));
  // Where the small "add Roland to the test app" job stands (src/appleTester.js).
  admin.get('/apple-tester', wrap(async (_req, res) => res.json(await (await import('./appleTester.js')).testerStatus())));
  admin.put('/paid-apis/:provider', paidApisPut);

  admin.get('/workspaces', wrap(async (_req, res) => {
    const list = await col('workspaces').find().sort({ createdAt: -1 }).toArray();
    res.json(await Promise.all(list.map((ws) => workspaceSummary(ws, { withCredentials: true }))));
  }));

  admin.post('/workspaces', wrap(async (req, res) => {
    const name = String(req.body?.name || '').trim();
    const dailyQuota = quotaClamp(req.body?.dailyQuota ?? config.defaultDailyQuota);
    if (!name || name.length > 80) return res.status(400).json({ error: 'Enter a workspace name (up to 80 characters).' });
    if (dailyQuota == null) return res.status(400).json({ error: QUOTA_ERROR });
    const uuid = crypto.randomUUID();
    const now = new Date().toISOString();
    const password = generatePassword();
    const email = `${slug(name)}-${uuid.slice(0, 6)}@leadgen.workspace`;
    await col('workspaces').insertOne({ uuid, name, dailyQuota, createdAt: now, updatedAt: now });
    await col('users').insertOne({
      id: crypto.randomUUID(), workspaceUuid: uuid, email, name: `${name} admin`, role: 'owner', generated: true,
      passwordHash: await hashPassword(password), passwordEnc: encrypt(password), createdAt: now,
    });
    res.status(201).json(await workspaceSummary(await col('workspaces').findOne({ uuid }), { withCredentials: true }));
  }));

  admin.get('/workspaces/:uuid', wrap(async (req, res) => {
    const ws = await col('workspaces').findOne({ uuid: req.params.uuid });
    if (!ws) return res.status(404).json({ error: 'Workspace not found' });
    const users = await col('users').find({ workspaceUuid: ws.uuid }).sort({ createdAt: 1 }).toArray();
    res.json({ ...(await workspaceSummary(ws, { withCredentials: true })), members: users.map(userOut) });
  }));

  admin.patch('/workspaces/:uuid', wrap(async (req, res) => {
    const set = { updatedAt: new Date().toISOString() };
    if (req.body?.name != null) {
      const name = String(req.body.name).trim();
      if (!name || name.length > 80) return res.status(400).json({ error: 'Enter a workspace name (up to 80 characters).' });
      set.name = name;
    }
    if (req.body?.dailyQuota !== undefined) {
      const q = quotaClamp(req.body.dailyQuota);
      if (q == null) return res.status(400).json({ error: QUOTA_ERROR });
      set.dailyQuota = q;
    }
    const r = await col('workspaces').findOneAndUpdate({ uuid: req.params.uuid }, { $set: set });
    if (!r) return res.status(404).json({ error: 'Workspace not found' });
    res.json(await workspaceSummary(r, { withCredentials: true }));
  }));

  admin.post('/workspaces/:uuid/reset-password', wrap(async (req, res) => {
    const owner = await col('users').findOne({ workspaceUuid: req.params.uuid, role: 'owner', generated: true });
    if (!owner) return res.status(404).json({ error: 'Workspace login not found' });
    const password = generatePassword();
    await col('users').updateOne({ id: owner.id }, { $set: { passwordHash: await hashPassword(password), passwordEnc: encrypt(password) } });
    res.json({ email: owner.email, password });
  }));

  admin.delete('/workspaces/:uuid', wrap(async (req, res) => {
    const { uuid } = req.params;
    if (!(await col('workspaces').findOne({ uuid }))) return res.status(404).json({ error: 'Workspace not found' });
    await cancelWorkspaceJobs(uuid);
    await Promise.all(['leads', 'jobs', 'users', 'usage'].map((c) => col(c).deleteMany({ workspaceUuid: uuid })));
    await col('workspaces').deleteOne({ uuid });
    const { leadDb } = await import('./lender/leadDb.js');
    const db = leadDb();
    if (db.configured) await db.removeWorkspace(uuid).catch((e) => console.warn(`[leadDb] workspace delete: ${e.message}`));
    res.json({ ok: true });
  }));

  app.use('/api/admin', admin);

  // ---------- workspace (tenant) API: /api/workspaces/:uuid/... ----------

  const ws = express.Router({ mergeParams: true });
  ws.use(requireWorkspace);

  ws.get('/', wrap(async (req, res) => {
    const usedToday = await usageRepo.today(req.workspace.uuid);
    res.json({
      uuid: req.workspace.uuid, name: req.workspace.name, dailyQuota: req.workspace.dailyQuota, usedToday,
      quotaTimeZone: config.quotaTimeZone, me: req.who, capabilities: caps(), defaults: DEFAULT_OPTIONS,
    });
  }));

  ws.get('/jobs', wrap(async (req, res) => res.json((await jobsRepo.list(req.workspace.uuid)).filter((j) => j.type !== 'lender' && j.type !== 'grok_discovery').map(withReenrichState))));

  // Re-enrich finished searches in place (owners / admins): the business engine runs again on the saved leads,
  // no new discovery, no daily quota. Body: { jobIds: [searchId, ...] }.
  ws.post('/jobs/reenrich', requireOwner, wrap(async (req, res) => {
    const ids = [...new Set((Array.isArray(req.body?.jobIds) ? req.body.jobIds : []).map(String).filter(Boolean))].slice(0, 200);
    if (!ids.length) return res.status(400).json({ error: 'Give the searches to re-enrich (jobIds).' });
    const queued = []; const errors = [];
    for (const id of ids) {
      const r = await createReenrichJob({ workspaceUuid: req.workspace.uuid, jobId: id, createdBy: req.who.email });
      if (r.error) errors.push({ id, error: r.error }); else queued.push(id);
    }
    res.status(queued.length ? 202 : 400).json({ queued, errors });
  }));

  ws.post('/jobs', wrap(async (req, res) => {
    const { category, location, target, options } = req.body || {};
    if (!category?.trim() || !location?.trim()) return res.status(400).json({ error: 'Enter a business type and a location.' });
    const remaining = req.workspace.dailyQuota ? req.workspace.dailyQuota - (await usageRepo.today(req.workspace.uuid)) : Infinity;
    if (remaining <= 0) {
      return res.status(429).json({ error: `Today's quota of ${req.workspace.dailyQuota} leads is used up. It resets at midnight (${config.quotaTimeZone}).` });
    }
    const job = await createJob({ workspaceUuid: req.workspace.uuid, createdBy: req.who.email, category, location, target, options });
    res.status(201).json(job);
  }));

  const loadJob = wrap(async (req, res, next) => {
    const job = await jobsRepo.get(req.workspace.uuid, req.params.id);
    if (!job) return res.status(404).json({ error: 'Search not found' });
    req.job = job;
    next();
  });

  ws.get('/jobs/:id', loadJob, (req, res) => res.json({ ...withReenrichState(req.job), logs: recentLogs(req.job.id), queuePosition: queuePosition(req.job.id) }));
  // The list leaves out each lead's research trail (large); one lead with its trail: /jobs/:id/leads/:leadId.
  ws.get('/jobs/:id/leads', loadJob, wrap(async (req, res) => res.json((await leadsRepo.byJob(req.workspace.uuid, req.job.id)).map(slimLead))));
  ws.get('/jobs/:id/leads/:leadId', loadJob, wrap(async (req, res) => {
    const lead = await leadsRepo.get(req.workspace.uuid, req.job.id, req.params.leadId);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    res.json(lead);
  }));

  ws.post('/jobs/:id/reenrich', requireOwner, loadJob, wrap(async (req, res) => {
    const r = await createReenrichJob({ workspaceUuid: req.workspace.uuid, jobId: req.job.id, createdBy: req.who.email });
    if (r.error) return res.status(r.status || 400).json({ error: r.error });
    res.status(202).json(r.job);
  }));

  ws.get('/jobs/:id/events', loadJob, (req, res) => {
    res.set({ 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.flushHeaders();
    const send = (e) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    const unsubscribe = subscribe(req.job.id, send);
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => { clearInterval(ping); unsubscribe(); });
  });

  ws.post('/jobs/:id/cancel', loadJob, wrap(async (req, res) => res.json({ ok: await cancelJob(req.job.id) })));

  ws.delete('/jobs/:id', loadJob, wrap(async (req, res) => {
    await cancelJob(req.job.id);
    await jobsRepo.remove(req.workspace.uuid, req.job.id);
    res.json({ ok: true });
  }));

  ws.get('/jobs/:id/export.csv', loadJob, wrap(async (req, res) => {
    const name = `${req.job.category}-${req.job.location}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    res.set({ 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="leads-${name}.csv"` });
    res.send('﻿' + toCsv(await leadsRepo.byJob(req.workspace.uuid, req.job.id)));
  }));

  // ---------- lender lead engine runs (job type "lender"; files in runs/<date>-<name>/) ----------

  const lenderOut = (j) => ({
    id: j.id, name: j.options?.name, status: j.status, options: j.options, stats: j.stats, error: j.error || null,
    createdBy: j.createdBy, createdAt: j.createdAt, finishedAt: j.finishedAt || null, run: path.basename(j.runDir || ''),
  });

  ws.get('/lender/jobs', wrap(async (req, res) => {
    const list = await col('jobs').find({ workspaceUuid: req.workspace.uuid, type: 'lender' }).sort({ createdAt: -1 }).limit(200).toArray();
    res.json({ defaults: LENDER_DEFAULTS, jobs: list.map(lenderOut) });
  }));

  ws.post('/lender/jobs', wrap(async (req, res) => {
    const { error, value } = lenderJobInput(req.body || {});
    if (error) return res.status(400).json({ error });
    const job = await createLenderJob({ workspaceUuid: req.workspace.uuid, createdBy: req.who.email, input: value });
    res.status(201).json(lenderOut(job));
  }));

  // ---------- daily lead schedule (src/lender/schedule) ----------

  const sched = () => import('./lender/schedule/index.js');
  const schedError = (res, e) => res.status(e?.status || 500).json({ error: String(e?.message || e).slice(0, 300) });
  ws.get('/lender/schedule', wrap(async (req, res) => {
    try { res.json(await (await sched()).scheduleView(req.workspace.uuid)); } catch (e) { schedError(res, e); }
  }));
  ws.put('/lender/schedule', requireOwner, wrap(async (req, res) => {
    const m = await sched();
    try { await m.saveSchedule(req.workspace.uuid, req.body || {}, req.who.email || null); res.json(await m.scheduleView(req.workspace.uuid)); } catch (e) { schedError(res, e); }
  }));
  for (const [path_, fn] of [['run', 'runNow'], ['stop', 'stopNow']]) {
    ws.post(`/lender/schedule/${path_}`, requireOwner, wrap(async (req, res) => {
      const m = await sched();
      try { await m[fn](req.workspace.uuid, req.who.email || null); res.json(await m.scheduleView(req.workspace.uuid)); } catch (e) { schedError(res, e); }
    }));
  }

  const loadLenderJob = wrap(async (req, res, next) => {
    const job = await jobsRepo.get(req.workspace.uuid, req.params.id);
    if (!job || job.type !== 'lender') return res.status(404).json({ error: 'Lender run not found' });
    req.job = job;
    next();
  });

  const runFile = (job, name) => (job.runDir ? path.join(job.runDir, name) : null);

  ws.get('/lender/jobs/:id', loadLenderJob, wrap(async (req, res) => {
    const { readJson } = await import('./lender/export.js');
    const state = readJson(runFile(req.job, 'state.json'));
    res.json({
      ...lenderOut(req.job), logs: recentLogs(req.job.id), queuePosition: queuePosition(req.job.id),
      run: state ? {
        status: state.status, stopReason: state.stopReason, done: state.done, stageStats: state.stageStats, missing: state.missing,
        grok: (state.grok?.batches || []).map((b) => ({ runId: b.runId, mode: b.mode, status: b.status, lenders: b.refs?.length || 0, error: b.error || null, reportedAt: b.reportedAt || null })),
        eval: state.eval || null,
      } : null,
      files: Object.fromEntries(['leads.csv', 'leads.json', 'report.md', 'grok-job.txt'].map((f) => [f, fs.existsSync(runFile(req.job, f) || '')])),
    });
  }));

  ws.get('/lender/jobs/:id/results', loadLenderJob, wrap(async (req, res) => {
    const { readJson } = await import('./lender/export.js');
    res.json(readJson(runFile(req.job, 'leads.json'), []));
  }));

  const sendRunFile = (name, type) => [loadLenderJob, (req, res) => {
    const file = runFile(req.job, name);
    if (!file || !fs.existsSync(file)) return res.status(404).json({ error: `${name} not written yet` });
    res.set({ 'content-type': type, 'content-disposition': `attachment; filename="${path.basename(req.job.runDir)}-${name}"` });
    res.send(fs.readFileSync(file));
  }];
  ws.get('/lender/jobs/:id/leads.csv', ...sendRunFile('leads.csv', 'text/csv; charset=utf-8'));
  ws.get('/lender/jobs/:id/report.md', ...sendRunFile('report.md', 'text/markdown; charset=utf-8'));
  ws.get('/lender/jobs/:id/grok-job.txt', ...sendRunFile('grok-job.txt', 'text/plain; charset=utf-8'));

  // Manual Grok mode: paste the bot's JSON answer.
  ws.post('/lender/jobs/:id/grok-import', loadLenderJob, wrap(async (req, res) => {
    const answer = req.body?.answer;
    if (!answer) return res.status(400).json({ error: 'Paste the JSON answer from Grok.' });
    const { importGrokReport } = await import('./lender/grok.js');
    let out;
    try { out = await importGrokReport(req.job.runDir, answer); } catch (e) { return res.status(400).json({ error: String(e.message).slice(0, 200) }); }
    await syncLenderRun(req.job);
    res.json(out);
  }));

  ws.post('/lender/jobs/:id/cancel', loadLenderJob, wrap(async (req, res) => res.json({ ok: await cancelJob(req.job.id) })));

  // Copy a finished run to the Lead Finder DB again (for example after the DB was configured).
  ws.post('/lender/jobs/:id/sync', loadLenderJob, wrap(async (req, res) => {
    const r = await syncLenderRun(req.job, { throwOnError: true });
    res.json({ ok: true, ...r });
  }));

  // ---------- Grok discovery: "find new lenders" jobs for the Grok bot (src/lender/grokDiscovery.js) ----------

  const discovery = () => import('./lender/grokDiscovery.js');

  ws.get('/lender/grok-discovery', wrap(async (req, res) => {
    const d = await discovery();
    const { grokMode } = await import('./lender/grok.js');
    const runs = await d.listDiscoveryRuns(req.workspace.uuid, 30);
    const rows = await d.candidateRows(req.workspace.uuid, { runIds: runs.map((r) => r.id) });
    res.json({
      mode: grokMode(), thinStates: d.THIN_STATES, defaultSinceDays: d.DEFAULT_SINCE_DAYS,
      pending: rows.filter((r) => r.data?.status === 'new').length,
      runs: runs.map((r) => d.discoveryRunOut(r, { withPrompt: r.status === 'waiting_manual' })),
    });
  }));

  ws.post('/lender/grok-discovery', wrap(async (req, res) => {
    const d = await discovery();
    const { error } = d.discoveryInput(req.body || {});
    if (error) return res.status(400).json({ error });
    try {
      res.status(201).json(await d.startGrokDiscovery({ workspaceUuid: req.workspace.uuid, createdBy: req.who.email || null, input: req.body || {}, mode: req.body?.mode || 'auto' }));
    } catch (e) { res.status(e?.status || 500).json({ error: String(e?.message || e).slice(0, 200) }); }
  }));

  ws.get('/lender/grok-discovery/:id', wrap(async (req, res) => {
    const d = await discovery();
    const run = await d.findDiscoveryRun(req.params.id, req.workspace.uuid);
    if (!run) return res.status(404).json({ error: 'Discovery run not found' });
    const rows = await d.candidateRows(req.workspace.uuid, { runIds: [run.id] });
    const lenders = rows.map((r) => {
      const c = r.data || {};
      return { seq: r.seq, status: c.status, company: c.company, website: c.website, domain: c.domain, hqCity: c.hqCity, hqState: c.hqState, phone: c.phone?.e164 || null,
        xUrl: c.xUrl, sourceUrl: c.sourceUrl, evidence: c.evidence || [], lenderId: c.lenderId || null, matchedBy: c.matchedBy || null, pickedBy: c.pickedBy || null, notes: c.notes || null };
    });
    res.json({ ...d.discoveryRunOut(run, { withPrompt: true }), lenders, rejected: run.stats?.rejectedList || [], summary: run.stats?.summary || null });
  }));

  ws.post('/lender/grok-discovery/:id/import', wrap(async (req, res) => {
    const answer = req.body?.answer;
    if (!answer) return res.status(400).json({ error: 'Paste the JSON answer from Grok.' });
    const d = await discovery();
    try { res.json(await d.importGrokDiscoveryReport(req.workspace.uuid, req.params.id, answer)); } catch (e) {
      res.status(e?.status || 500).json({ error: String(e?.message || e).slice(0, 200) });
    }
  }));

  // ---------- lender leads (Lead Finder DB, this workspace only) ----------

  const leadsDb = async () => (await import('./lender/leadDb.js')).leadDb();
  const dbError = (res, e) => res.status(e?.status || 500).json({ error: String(e?.message || e).slice(0, 300) });

  ws.get('/lender/leads', wrap(async (req, res) => {
    const db = await leadsDb();
    if (!db.configured) return res.json({ configured: false, leads: [], runs: [] });
    try { res.json({ configured: true, ...(await db.list(req.workspace.uuid, { schedule: await leadRules(req) })) }); } catch (e) { dbError(res, e); }
  }));

  // The settings that say which leads are grade A (good) and which are grade B (the others).
  const leadRules = async (req) => (await sched()).getSchedule(req.workspace.uuid);
  const graded = async (req, rows) => (await import('./lender/schedule/rules.js')).withLeadGrade(rows, await leadRules(req));

  const sendLeadsCsv = async (req, res, ids) => {
    const db = await leadsDb();
    const { leadsToCsv } = await import('./lender/leadView.js');
    try {
      const rows = await graded(req, await db.exportRows(req.workspace.uuid, ids));
      if (!ids) rows.sort((a, b) => (a.grade || 'Z').localeCompare(b.grade || 'Z')); // good leads first, blocked last
      const slugName = String(req.workspace.name || 'workspace').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'workspace';
      res.set({ 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="lender-leads-${slugName}-${new Date().toISOString().slice(0, 10)}.csv"` });
      res.send(leadsToCsv(rows));
    } catch (e) { dbError(res, e); }
  };
  ws.get('/lender/leads.csv', wrap((req, res) => sendLeadsCsv(req, res, null)));
  // Owner-contact coverage of the workspace (read only), shown next to the "Re-enrich existing leads" control.
  ws.get('/lender/enrich/coverage', wrap(async (req, res) => {
    const db = await leadsDb();
    if (!db.configured) return res.json({ configured: false });
    try { res.json({ configured: true, ...(await db.coverage(req.workspace.uuid)) }); } catch (e) { dbError(res, e); }
  }));
  ws.post('/lender/leads/export', wrap(async (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean).slice(0, 10000) : null;
    if (!ids?.length) return res.status(400).json({ error: 'No leads selected' });
    return sendLeadsCsv(req, res, ids);
  }));

  ws.get('/lender/leads/:id', wrap(async (req, res) => {
    const db = await leadsDb();
    try {
      const lead = await db.get(req.workspace.uuid, req.params.id);
      if (!lead) return res.status(404).json({ error: 'Lead not found' });
      res.json((await graded(req, [lead]))[0]);
    } catch (e) { dbError(res, e); }
  }));

  ws.patch('/lender/leads/:id', wrap(async (req, res) => {
    const db = await leadsDb();
    const { status, note } = req.body || {};
    try { res.json({ saved: await db.saveSales(req.workspace.uuid, req.params.id, { status, note }, req.who.email || null) }); } catch (e) { dbError(res, e); }
  }));

  // ---------- rep batches + call sheets (Lead Finder DB, sql/005) ----------

  const repsMod = () => import('./lender/reps.js');
  ws.get('/lender/batches', wrap(async (req, res) => {
    const db = await leadsDb();
    if (!db.configured) return res.json({ configured: false, batches: [], available: {} });
    const { BATCH_GRADES } = await repsMod();
    try { res.json({ configured: true, ...(await db.listBatches(req.workspace.uuid, { grades: BATCH_GRADES[req.query.grades] || BATCH_GRADES.AB })) }); } catch (e) { dbError(res, e); }
  }));

  ws.post('/lender/batches', wrap(async (req, res) => {
    const db = await leadsDb();
    const { BATCH_GRADES, BATCH_SIZE, TIMEZONES } = await repsMod();
    const b = req.body || {};
    const timezone = b.timezone ? String(b.timezone) : null;
    if (timezone && !TIMEZONES.includes(timezone)) return res.status(400).json({ error: `Unknown time zone. Use one of: ${TIMEZONES.join(', ')}.` });
    const size = b.size == null ? BATCH_SIZE : Number(b.size);
    if (!Number.isInteger(size) || size < 1 || size > 100) return res.status(400).json({ error: 'Batch size must be 1 to 100.' });
    const grades = BATCH_GRADES[b.grades || 'AB'];
    if (!grades) return res.status(400).json({ error: `Grades must be one of: ${Object.keys(BATCH_GRADES).join(', ')}.` });
    try { res.status(201).json(await db.createBatch(req.workspace.uuid, { timezone, size, grades, by: req.who.email || null, schedule: await leadRules(req) })); } catch (e) { dbError(res, e); }
  }));

  const loadBatch = wrap(async (req, res, next) => {
    const db = await leadsDb();
    try {
      const batch = await db.getBatch(req.workspace.uuid, req.params.batchId);
      if (!batch) return res.status(404).json({ error: 'Batch not found' });
      req.batch = batch; req.db = db;
      next();
    } catch (e) { dbError(res, e); }
  });

  ws.get('/lender/batches/:batchId/call-sheet.html', loadBatch, wrap(async (req, res) => {
    const { renderCallSheet } = await repsMod();
    try {
      const rows = await graded(req, await req.db.getMany(req.workspace.uuid, req.batch.lead_ids || []));
      res.set({ 'content-type': 'text/html; charset=utf-8', 'content-disposition': `${req.query.download ? 'attachment' : 'inline'}; filename="${req.batch.id}-call-sheet.html"` });
      res.send(renderCallSheet(req.batch, rows));
    } catch (e) { dbError(res, e); }
  }));

  ws.get('/lender/batches/:batchId/leads.csv', loadBatch, wrap(async (req, res) => {
    const { leadsToCsv } = await import('./lender/leadView.js');
    try {
      const rows = await graded(req, await req.db.exportRows(req.workspace.uuid, req.batch.lead_ids || []));
      res.set({ 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${req.batch.id}.csv"` });
      res.send(leadsToCsv(rows));
    } catch (e) { dbError(res, e); }
  }));

  // Users of this workspace
  ws.get('/paid-apis', paidApisGet);
  ws.put('/paid-apis/:provider', requireOwner, paidApisPut);

  ws.get('/users', wrap(async (req, res) => {
    const users = await col('users').find({ workspaceUuid: req.workspace.uuid }).sort({ createdAt: 1 }).toArray();
    res.json(users.map(userOut));
  }));

  ws.post('/users', requireOwner, wrap(async (req, res) => {
    const email = normalizeEmail(req.body?.email);
    const name = String(req.body?.name || '').trim().slice(0, 80) || null;
    const role = req.body?.role === 'owner' ? 'owner' : 'member';
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
    const given = String(req.body?.password || '');
    if (given && given.length < 8) return res.status(400).json({ error: 'Passwords need at least 8 characters.' });
    if (await col('users').findOne({ email })) return res.status(409).json({ error: 'A user with this email already exists.' });
    const password = given || generatePassword();
    const user = { id: crypto.randomUUID(), workspaceUuid: req.workspace.uuid, email, name, role, generated: false, passwordHash: await hashPassword(password), createdAt: new Date().toISOString() };
    await col('users').insertOne(user);
    res.status(201).json({ user: userOut(user), password });
  }));

  ws.post('/users/:id/reset-password', requireOwner, wrap(async (req, res) => {
    const user = await col('users').findOne({ id: req.params.id, workspaceUuid: req.workspace.uuid });
    if (!user) return res.status(404).json({ error: 'User not found' });
    const password = generatePassword();
    const set = { passwordHash: await hashPassword(password) };
    if (user.generated) set.passwordEnc = encrypt(password); // keep the admin portal's copy in sync
    await col('users').updateOne({ id: user.id }, { $set: set });
    res.json({ email: user.email, password });
  }));

  ws.delete('/users/:id', requireOwner, wrap(async (req, res) => {
    const user = await col('users').findOne({ id: req.params.id, workspaceUuid: req.workspace.uuid });
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.generated) return res.status(400).json({ error: 'The workspace login created by the admin can’t be removed here.' });
    if (req.who.kind === 'user' && req.who.id === user.id) return res.status(400).json({ error: 'You can’t remove yourself.' });
    await col('users').deleteOne({ id: user.id });
    res.json({ ok: true });
  }));

  // Email Campaigns Tool: inbox warm-up and health from Instantly (warm-up only; see src/instantly/routes.js)
  ws.use('/email/instantly', instantlyRouter());
  // Connected apps (API keys, audit log, sending logins + master switch): src/connect/routes.js
  ws.use('/connect', connectOwnerRouter());

  app.use('/api/workspaces/:uuid', ws);

  // Connected-apps API v1 for other apps (Casa-Libre admin, AiroLend): Bearer API key, scoped (src/connect).
  app.use('/api/connect/v1', connectApiRouter());
  app.use('/api/connect/t', trackingRouter());
  app.use('/t', trackingRouter()); // short paths used on the tracking addresses

  app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

  // ---------- frontend (single-page app) ----------

  if (fs.existsSync(config.clientDist)) {
    app.use(express.static(config.clientDist, { index: false, maxAge: '1h' }));
    app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(config.clientDist, 'index.html')));
  }

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err?.code === 'local_safe') return res.status(403).json({ error: err.message, code: 'local_safe' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong on the server. Check the server log.' });
  });

  return app;
}
