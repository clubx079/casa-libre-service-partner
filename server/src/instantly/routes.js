// /api/workspaces/:uuid/email/instantly/... — warm-up and inbox health from Instantly (API v2).
// Env: INSTANTLY_API_KEY (the workspace's API key), INSTANTLY_WORKSPACE_UUID (optional: the one Lead Gen
// workspace that may see and change it; empty = every workspace). Read at request time.
// Reading is open to the workspace's users; every change (warm-up on/off, settings, pause/resume) is owner-only.
// Instantly is used for WARM-UP ONLY: no route here creates, launches or sends a campaign. Campaigns that exist in
// Instantly are only listed (read-only), so the Campaigns page shows what was sent.
import express from 'express';
import { requireOwner } from '../auth.js';
import { shapeAccount, summarizeAccounts, shapeVitals, warmupPatch, RECOMMENDED, INCREMENTS, shapeCampaign, shapeSentEmail, shapeMailItem, shapeMailMessage, MAIL_FOLDERS } from './view.js';

const BASE = 'https://api.instantly.ai/api/v2';
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const cache = new Map(); // key -> { at, value }
const TTL = { accounts: 60e3, vitals: 15 * 60e3, guard: 5 * 60e3, campaigns: 60e3 };
const cached = async (key, ttl, fn, force) => {
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.at < ttl) return hit.value;
  const value = await fn();
  cache.set(key, { at: Date.now(), value });
  return value;
};
export const clearInstantlyCache = () => cache.clear();

export class InstantlyError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

export function instantlyClient(apiKey, fetchImpl = globalThis.fetch) {
  async function call(method, path, body) {
    let res;
    try {
      res = await fetchImpl(`${BASE}${path}`, {
        method,
        headers: { authorization: `Bearer ${apiKey}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(path.startsWith('/emails') ? 25000 : 45000),
      });
    } catch (e) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new InstantlyError('Instantly did not answer in time (its mail API can be slow). Try again in a minute.', 504);
      throw e;
    }
    const text = await res.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
      const msg = (data && (data.message || data.error)) || `Instantly answered ${res.status}`;
      throw new InstantlyError(res.status === 401 ? 'Instantly refused the API key (401). Check INSTANTLY_API_KEY.' : res.status === 402 ? 'Instantly says the plan has no API access (402).' : `Instantly: ${msg}`, res.status);
    }
    return data;
  }
  return {
    async accounts() {
      const out = []; let after = null;
      for (let i = 0; i < 20; i++) {
        const q = new URLSearchParams({ limit: '100', ...(after ? { starting_after: after } : {}) });
        const page = await call('GET', `/accounts?${q}`);
        out.push(...(page?.items || []));
        after = page?.next_starting_after;
        if (!after || !page?.items?.length) break;
      }
      return out;
    },
    account: (email) => call('GET', `/accounts/${encodeURIComponent(email)}`),
    warmupAnalytics: (emails) => call('POST', '/accounts/warmup-analytics', { emails }),
    vitals: (emails) => call('POST', '/accounts/test/vitals', { accounts: emails }),
    dailyAnalytics: (emails, start) => call('GET', `/accounts/analytics/daily?${new URLSearchParams([['start_date', start], ...emails.map((e) => ['emails', e])])}`),
    campaigns: () => call('GET', '/campaigns?limit=100'),
    campaignAnalytics: () => call('GET', '/campaigns/analytics'),
    emails: (params) => call('GET', `/emails?${new URLSearchParams(params)}`),
    unreadCount: () => call('GET', '/emails/unread/count'),
    campaignEmails: (id) => call('GET', `/emails?${new URLSearchParams({ campaign_id: id, limit: '50' })}`),
    enableWarmup: (emails) => call('POST', '/accounts/warmup/enable', { emails }),
    disableWarmup: (emails) => call('POST', '/accounts/warmup/disable', { emails }),
    patch: (email, body) => call('PATCH', `/accounts/${encodeURIComponent(email)}`, body),
    pause: (email) => call('POST', `/accounts/${encodeURIComponent(email)}/pause`),
    resume: (email) => call('POST', `/accounts/${encodeURIComponent(email)}/resume`),
    markFixed: (email) => call('POST', `/accounts/${encodeURIComponent(email)}/mark-fixed`),
  };
}

const chunks = (list, n) => { const out = []; for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n)); return out; };

/** Accounts + warm-up analytics, shaped. */
async function loadAccounts(api) {
  let raw = await api.accounts();
  // The list may leave out the warm-up settings object: read those inboxes one by one (a handful at a time).
  if (raw.some((a) => !('warmup' in a))) {
    const full = [];
    for (const part of chunks(raw, 5)) full.push(...await Promise.all(part.map((a) => ('warmup' in a ? a : api.account(a.email).catch(() => a)))));
    raw = full;
  }
  const emails = raw.map((a) => a.email);
  const daily = {}; const aggregate = {};
  for (const part of chunks(emails, 100)) {
    const wa = await api.warmupAnalytics(part).catch(() => null);
    Object.assign(daily, wa?.email_date_data || {});
    Object.assign(aggregate, wa?.aggregate_data || {});
  }
  const accounts = raw.map((a) => shapeAccount(a, { daily: daily[a.email], aggregate: aggregate[a.email] }))
    .sort((x, y) => x.domain.localeCompare(y.domain) || x.email.localeCompare(y.email));
  return { accounts, summary: summarizeAccounts(accounts), fetchedAt: new Date().toISOString(), raw };
}

/** Safety check: is anything being SENT through Instantly campaigns? (It should not be.) */
async function loadGuard(api, emails) {
  const start = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
  const [camps, daily] = await Promise.all([
    api.campaigns().catch(() => null),
    emails.length ? api.dailyAnalytics(emails.slice(0, 200), start).catch(() => null) : [],
  ]);
  const items = camps?.items || [];
  return {
    campaigns: camps ? items.length : null,
    activeCampaigns: camps ? items.filter((c) => c.status === 1).length : null,
    campaignSent30: Array.isArray(daily) ? daily.reduce((s, d) => s + (Number(d.sent) || 0), 0) : null,
  };
}

function settingsOut() {
  return { recommended: RECOMMENDED, increments: INCREMENTS };
}

export function instantlyRouter({ fetchImpl } = {}) {
  const r = express.Router({ mergeParams: true });

  // Is Instantly set up for this workspace? Everything below needs it.
  r.use((req, res, next) => {
    const key = process.env.INSTANTLY_API_KEY || '';
    const only = (process.env.INSTANTLY_WORKSPACE_UUID || '').trim();
    if (!key) return res.json({ configured: false, reason: 'INSTANTLY_API_KEY is not set on the server.' });
    if (only && only !== req.workspace.uuid) return res.json({ configured: false, reason: 'Instantly is connected to another workspace.' });
    req.instantly = instantlyClient(key, fetchImpl || globalThis.fetch);
    req.cacheKey = `${key.slice(-6)}:`;
    next();
  });

  const fail = (res, e) => res.status(e?.code === 'local_safe' ? 403 : e instanceof InstantlyError ? 502 : 500).json({ error: e.message, code: e?.code || undefined, instantlyStatus: e instanceof InstantlyError ? e.status || null : null });
  const accountsFor = (req, force) => cached(req.cacheKey + 'accounts', TTL.accounts, () => loadAccounts(req.instantly), force);
  const changed = (req) => { for (const k of cache.keys()) if (k.startsWith(req.cacheKey) && !k.endsWith('vitals')) cache.delete(k); };
  const known = async (req, emails) => {
    const { accounts } = await accountsFor(req);
    const mine = new Set(accounts.map((a) => a.email.toLowerCase()));
    const list = [...new Set((Array.isArray(emails) ? emails : [emails]).map((e) => String(e || '').trim().toLowerCase()))].filter(Boolean);
    const unknown = list.filter((e) => !mine.has(e));
    return { list, unknown };
  };

  // Everything the Inboxes / Overview pages show.
  r.get('/', wrap(async (req, res) => {
    try {
      const force = req.query.refresh === '1';
      const data = await accountsFor(req, force);
      const guard = await cached(req.cacheKey + 'guard', TTL.guard, () => loadGuard(req.instantly, data.accounts.map((a) => a.email)), force);
      const vitals = cache.get(req.cacheKey + 'vitals')?.value || null;
      res.json({ configured: true, fetchedAt: data.fetchedAt, accounts: data.accounts, summary: data.summary, guard, vitals, settings: settingsOut() });
    } catch (e) { fail(res, e); }
  }));

  // Campaigns in Instantly, read-only: settings + counts. Nothing here creates, edits or launches one.
  r.get('/campaigns', wrap(async (req, res) => {
    try {
      const value = await cached(req.cacheKey + 'campaigns', TTL.campaigns, async () => {
        const [camps, stats] = await Promise.all([req.instantly.campaigns(), req.instantly.campaignAnalytics().catch(() => [])]);
        const byId = new Map((Array.isArray(stats) ? stats : []).map((a) => [a.campaign_id, a]));
        const campaigns = (camps?.items || []).map((c) => shapeCampaign(c, byId.get(c.id)))
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        return { campaigns, fetchedAt: new Date().toISOString() };
      }, req.query.refresh === '1');
      res.json(value);
    } catch (e) { fail(res, e); }
  }));

  // The emails one campaign sent (no bodies).
  r.get('/campaigns/:id/emails', wrap(async (req, res) => {
    try {
      const camps = (await req.instantly.campaigns())?.items || [];
      if (!camps.some((c) => c.id === req.params.id)) return res.status(404).json({ error: 'Not a campaign of this Instantly workspace.' });
      const page = await req.instantly.campaignEmails(req.params.id);
      res.json({ emails: (page?.items || []).map(shapeSentEmail) });
    } catch (e) { fail(res, e); }
  }));

  // Mailbox (Gmail-style, read-only): the emails of one inbox, by folder. Viewing never marks anything read.
  // query: account (an inbox of this workspace, or empty = all inboxes), folder inbox|sent|all|unread, q, after (page cursor)
  r.get('/mail', wrap(async (req, res) => {
    try {
      const folder = MAIL_FOLDERS.includes(req.query.folder) ? req.query.folder : 'inbox';
      const params = { limit: '50' };
      if (req.query.account) {
        const { list, unknown } = await known(req, req.query.account);
        if (unknown.length) return res.status(404).json({ error: 'Not an Instantly inbox of this workspace.' });
        params.eaccount = list[0];
      }
      if (folder === 'inbox') params.email_type = 'received';
      if (folder === 'sent') params.email_type = 'sent';
      if (folder === 'unread') params.is_unread = 'true';
      const q = String(req.query.q || '').trim().slice(0, 200);
      if (q) params.search = q;
      if (req.query.after) params.starting_after = String(req.query.after).slice(0, 200);
      const page = await req.instantly.emails(params);
      res.json({ folder, account: params.eaccount || null, emails: (page?.items || []).map((e) => shapeMailItem(e, params.eaccount)), next: page?.next_starting_after || null });
    } catch (e) { fail(res, e); }
  }));

  // One thread, oldest first, with bodies. Only threads that belong to this workspace's inboxes.
  r.get('/mail/thread/:threadId', wrap(async (req, res) => {
    try {
      const page = await req.instantly.emails({ thread_id: req.params.threadId, limit: '100' });
      const { accounts } = await accountsFor(req);
      const mine = new Set(accounts.map((a) => a.email.toLowerCase()));
      const items = (page?.items || []).filter((e) => e.thread_id === req.params.threadId && mine.has(String(e.eaccount || '').toLowerCase()));
      if (!items.length) return res.status(404).json({ error: 'Thread not found in this workspace\'s inboxes.' });
      const messages = items.map(shapeMailMessage).sort((a, b) => String(a.at).localeCompare(String(b.at)));
      res.json({ threadId: req.params.threadId, subject: messages[0].subject, messages });
    } catch (e) { fail(res, e); }
  }));

  // Unread replies across the inboxes (Instantly's own count).
  r.get('/mail/unread', wrap(async (req, res) => {
    try { res.json({ count: Number((await req.instantly.unreadCount())?.count) || 0 }); } catch (e) { fail(res, e); }
  }));

  // Instantly's DNS check (MX / SPF / DKIM / DMARC) for every inbox's domain. Cached 15 minutes.
  r.post('/vitals', wrap(async (req, res) => {
    try {
      const { accounts } = await accountsFor(req);
      const value = await cached(req.cacheKey + 'vitals', TTL.vitals, async () => ({
        checkedAt: new Date().toISOString(),
        domains: shapeVitals(await req.instantly.vitals(accounts.map((a) => a.email))),
      }), req.query.refresh === '1');
      res.json(value);
    } catch (e) { fail(res, e); }
  }));

  // Warm-up on / off for some inboxes. body { emails: [...], on: true|false }
  r.post('/warmup', requireOwner, wrap(async (req, res) => {
    try {
      const { list, unknown } = await known(req, req.body?.emails);
      if (!list.length) return res.status(400).json({ error: 'Pick at least one inbox.' });
      if (unknown.length) return res.status(400).json({ error: `Not an Instantly inbox of this workspace: ${unknown.join(', ')}` });
      const on = req.body?.on !== false;
      const job = await (on ? req.instantly.enableWarmup(list) : req.instantly.disableWarmup(list));
      console.log(`instantly: warm-up ${on ? 'ON' : 'OFF'} for ${list.join(', ')} by ${req.who.email}`);
      changed(req);
      res.json({ ok: true, on, emails: list, job: job ? { id: job.id, status: job.status } : null });
    } catch (e) { fail(res, e); }
  }));

  // Warm-up settings for one or more inboxes. body { emails: [...], settings: {...} }
  r.post('/settings', requireOwner, wrap(async (req, res) => {
    try {
      const { list, unknown } = await known(req, req.body?.emails);
      if (!list.length) return res.status(400).json({ error: 'Pick at least one inbox.' });
      if (unknown.length) return res.status(400).json({ error: `Not an Instantly inbox of this workspace: ${unknown.join(', ')}` });
      const settings = req.body?.settings || {};
      const done = [];
      for (const email of list) {
        const current = await req.instantly.account(email);
        const { body, errors } = warmupPatch(settings, current);
        if (errors.length) return res.status(400).json({ error: errors.join(' '), done });
        await req.instantly.patch(email, body);
        done.push(email);
      }
      console.log(`instantly: warm-up settings ${JSON.stringify(settings)} for ${done.join(', ')} by ${req.who.email}`);
      changed(req);
      res.json({ ok: true, emails: done });
    } catch (e) { fail(res, e); }
  }));

  // Pause / resume an inbox in Instantly (stops warm-up and everything else), or clear a fixed error.
  for (const action of ['pause', 'resume', 'mark-fixed']) {
    r.post(`/accounts/:email/${action}`, requireOwner, wrap(async (req, res) => {
      try {
        const { list, unknown } = await known(req, req.params.email);
        if (unknown.length) return res.status(404).json({ error: 'Not an Instantly inbox of this workspace.' });
        const email = list[0];
        await (action === 'pause' ? req.instantly.pause(email) : action === 'resume' ? req.instantly.resume(email) : req.instantly.markFixed(email));
        console.log(`instantly: ${action} ${email} by ${req.who.email}`);
        changed(req);
        res.json({ ok: true, email, action });
      } catch (e) { fail(res, e); }
    }));
  }

  return r;
}

// ---------- shared with the Connected-apps API (src/connect) ----------

/** Instantly for one workspace: { configured: true, api, cacheKey } or { configured: false, reason }. */
export function instantlyFor(workspaceUuid, fetchImpl = globalThis.fetch) {
  const key = process.env.INSTANTLY_API_KEY || '';
  const only = (process.env.INSTANTLY_WORKSPACE_UUID || '').trim();
  if (!key) return { configured: false, reason: 'INSTANTLY_API_KEY is not set on the server.' };
  if (only && only !== workspaceUuid) return { configured: false, reason: 'Instantly is connected to another workspace.' };
  return { configured: true, api: instantlyClient(key, fetchImpl), cacheKey: `${key.slice(-6)}:` };
}
/** Accounts + warm-up analytics (same 60 s cache as the Email pages). */
export const instantlyAccounts = (ctx, force = false) => cached(ctx.cacheKey + 'accounts', TTL.accounts, () => loadAccounts(ctx.api), force);
/** Forget cached reads after a change. */
export const instantlyChanged = (ctx) => { for (const k of cache.keys()) if (k.startsWith(ctx.cacheKey) && !k.endsWith('vitals')) cache.delete(k); };
/** Instantly's DNS check (15 min cache), or null when not checked yet and `ifCached`. */
export async function instantlyVitals(ctx, { force = false, ifCached = false } = {}) {
  if (ifCached && !force) return cache.get(ctx.cacheKey + 'vitals')?.value || null;
  const { accounts } = await instantlyAccounts(ctx);
  return cached(ctx.cacheKey + 'vitals', TTL.vitals, async () => ({ checkedAt: new Date().toISOString(), domains: shapeVitals(await ctx.api.vitals(accounts.map((a) => a.email))) }), force);
}
