// Real-time events for connected apps (Server-Sent Events, /api/connect/v1/events).
// emit() is called where things happen (settings saved, campaign changed, send results). The watcher fills in what
// happens elsewhere (new leads, run progress, warm-up / health changes, new replies) by looking every 20 s, only
// while at least one app listens, and only at the workspaces someone listens to.
import { EventEmitter } from 'node:events';

const bus = new EventEmitter().setMaxListeners(500);
const listeners = new Map(); // ws -> count
const state = new Map(); // ws -> last seen signatures
const st = { timer: null, running: false, lastTick: null, lastError: null };

export const EVENT_TYPES = ['lead.new', 'run.progress', 'run.finished', 'inbox.changed', 'reply.new', 'campaign.updated', 'send.result', 'settings.changed'];

/** data may carry email / domain / runName so each key only gets what is in its scopes. */
export function emit(workspace, type, data = {}) {
  const e = { type, workspace, at: new Date().toISOString(), data };
  bus.emit('event', e);
  return e;
}

/** Listen to some workspaces. Returns an unsubscribe function. */
export function subscribe(workspaces, fn) {
  const set = new Set(workspaces);
  const h = (e) => { if (set.has(e.workspace)) fn(e); };
  bus.on('event', h);
  for (const w of set) listeners.set(w, (listeners.get(w) || 0) + 1);
  return () => {
    bus.off('event', h);
    for (const w of set) { const n = (listeners.get(w) || 1) - 1; if (n <= 0) listeners.delete(w); else listeners.set(w, n); }
  };
}
export const listenedWorkspaces = () => [...listeners.keys()];

// ---------- watcher ----------

/** Compare two snapshots of a workspace and return the events to send (pure). */
export function diffSnapshots(prev, next) {
  const out = [];
  if (!prev) return out;
  if (next.leads && prev.leads) {
    const known = new Set(prev.leads.ids);
    const fresh = next.leads.rows.filter((r) => !known.has(r.id) && (!prev.leads.newest || String(r.first_seen || r.updated_at) > prev.leads.newest));
    for (const r of fresh.slice(0, 50)) out.push(['lead.new', { id: r.id, company: r.company || null, grade: r.grade || null, runName: r.run_name || null }]);
  }
  if (next.schedule && prev.schedule) {
    const a = prev.schedule; const b = next.schedule;
    if (b.runningId && b.progress !== a.progress) out.push(['run.progress', { day: b.runningId, doing: b.doing, found: b.found, good: b.good, saved: b.saved }]);
    if (a.runningId && a.runningId !== b.runningId) out.push(['run.finished', { day: a.runningId, status: b.lastStatus, reason: b.lastReason, good: b.lastGood, saved: b.lastSaved }]);
  }
  if (next.inboxes && prev.inboxes) {
    for (const [email, sig] of Object.entries(next.inboxes)) {
      const old = prev.inboxes[email];
      if (old && old !== sig) out.push(['inbox.changed', { email, domain: email.split('@')[1] || null, was: old, now: sig }]);
    }
  }
  if (next.unread != null && prev.unread != null && next.unread > prev.unread) out.push(['reply.new', { unread: next.unread, added: next.unread - prev.unread }]);
  return out;
}

async function snapshot(ws, deps) {
  const snap = {};
  const tasks = [
    deps.leads && deps.leads(ws).then((rows) => {
      const sorted = [...rows].sort((x, y) => String(y.first_seen || y.updated_at).localeCompare(String(x.first_seen || x.updated_at)));
      snap.leads = { ids: rows.map((r) => r.id), rows: sorted.slice(0, 200), newest: sorted[0] ? String(sorted[0].first_seen || sorted[0].updated_at) : null };
    }),
    deps.schedule && deps.schedule(ws).then((v) => {
      const r = v.running; const last = v.days?.find((d) => d.status !== 'running');
      snap.schedule = {
        runningId: r?.id || null, doing: r?.now?.doing || null, found: r?.now?.found ?? null, good: r?.totals?.good ?? null, saved: r?.totals?.saved ?? null,
        progress: r ? JSON.stringify([r.rounds?.length, r.now?.doing, r.now?.found, r.totals?.good, r.totals?.saved]) : null,
        lastStatus: last?.status || null, lastReason: last?.reason || null, lastGood: last?.totals?.good ?? null, lastSaved: last?.totals?.saved ?? null,
      };
    }),
    deps.inboxes && deps.inboxes(ws).then((accounts) => {
      if (accounts) snap.inboxes = Object.fromEntries(accounts.map((a) => [a.email, `${a.status?.label}|${a.warmup?.label}|${a.warmup?.score ?? '-'}`]));
    }),
    deps.unread && deps.unread(ws).then((n) => { if (n != null) snap.unread = n; }),
  ].filter(Boolean).map((p) => p.catch((e) => { st.lastError = { at: new Date().toISOString(), message: String(e.message).slice(0, 200) }; }));
  await Promise.all(tasks);
  return snap;
}

export async function watchOnce(deps = defaultDeps) {
  if (st.running) return;
  st.running = true;
  try {
    const d = typeof deps === 'function' ? await deps() : deps;
    for (const ws of listenedWorkspaces()) {
      const next = await snapshot(ws, d);
      const prev = state.get(ws);
      for (const [type, data] of diffSnapshots(prev, next)) emit(ws, type, data);
      state.set(ws, { ...(prev || {}), ...next });
    }
    for (const ws of state.keys()) if (!listeners.has(ws)) state.delete(ws);
    st.lastTick = new Date().toISOString();
  } finally { st.running = false; }
}

// Real data sources (loaded lazily so tests can run the pure parts alone).
async function defaultDeps() {
  const [{ leadDb }, sched, inst] = await Promise.all([import('../lender/leadDb.js'), import('../lender/schedule/index.js'), import('../instantly/routes.js')]);
  return {
    leads: async (ws) => { const db = leadDb(); if (!db.configured) return []; return (await db.list(ws, { schedule: await sched.getSchedule(ws) })).leads; },
    schedule: (ws) => sched.scheduleView(ws),
    inboxes: async (ws) => { const c = inst.instantlyFor(ws); if (!c.configured) return null; return (await inst.instantlyAccounts(c)).accounts; },
    unread: async (ws) => { const c = inst.instantlyFor(ws); if (!c.configured) return null; return Number((await c.api.unreadCount())?.count) || 0; },
  };
}

export function startWatcher({ everyMs = 20000 } = {}) {
  if (st.timer) return false;
  st.timer = setInterval(() => { if (listeners.size) watchOnce().catch((e) => { st.lastError = { at: new Date().toISOString(), message: e.message }; }); }, everyMs);
  st.timer.unref?.();
  return true;
}
export function stopWatcher() { clearInterval(st.timer); st.timer = null; }
export const watcherState = () => ({ on: Boolean(st.timer), lastTick: st.lastTick, lastError: st.lastError, listening: listenedWorkspaces().length });
export const _resetBus = () => { bus.removeAllListeners(); listeners.clear(); state.clear(); };
