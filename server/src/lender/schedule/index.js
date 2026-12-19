// Daily lead schedule: finds new lenders every day until the day's target of good leads (a range, e.g. 40-50) is saved.
// Every other lender found on the way is saved and researched too (or left out of the list: settings saveMode).
//
// A tick runs every 30 s inside the server (startScheduler, src/index.js). For each workspace with a schedule it
//   1. starts the day when it is due (rules.dueToday), or when someone pressed "Run now"
//   2. runs the day in small rounds: each round is one normal lender run (src/jobs.js) of 10-40 new lenders in a few
//      states; known lenders are skipped there before anything is paid
//   3. after each round counts the good leads in the database and starts the next round, or ends the day
// Everything is stored in the database (kv rows), so a deploy or crash in the middle of a day is picked up again.
// Job ids are fixed per day, round and try: two servers alive at the same moment can't start the same round twice.
import { kvGet, kvSet } from '../../kv.js';
import { col, jobsRepo } from '../../db.js';
import { leadDb } from '../leadDb.js';
import {
  SCHEDULE_DEFAULTS, cleanSchedule, dueToday, nextStart, isGoodLead, missingPoints, nextSource, advanceCursor, roundLimit,
  stopReason, dayTotals, spendOf, engineSwitches, goodRule, MAX_TRIES, NOT_GOOD, zoned,
} from './rules.js';
import { assertNotLocalSafe, localSafe } from '../../localSafe.js';

const KEEP_DAYS = 60;
const ROUND_MINUTES = 180; // safety stop of one round (a round of 40 takes about 45 minutes, the first after a deploy longer)
const key = { schedule: (ws) => `lender-schedule:${ws}`, days: (ws) => `lender-days:${ws}`, cursor: (ws) => `lender-cursor:${ws}` };
const st = { timer: null, lastTick: null, lastError: null };

// ---------- settings ----------

export async function getSchedule(ws) {
  const saved = await kvGet(key.schedule(ws));
  return { ...SCHEDULE_DEFAULTS, ...(saved || {}), saved: Boolean(saved) };
}

export async function saveSchedule(ws, input, by = null, now = new Date()) {
  assertNotLocalSafe('changing the daily lead schedule (the live server uses these settings)');
  const { saved: _s, updatedAt: _u, updatedBy: _b, armedAt, ...current } = await getSchedule(ws);
  const { value, errors } = cleanSchedule(input, current);
  if (errors.length) { const e = new Error(errors.join(' ')); e.status = 400; throw e; }
  // A new start (turned on, or another time / zone / days) counts from now: a start time already passed today waits for the next day.
  const restart = value.enabled && (!current.enabled || !armedAt || ['time', 'timezone'].some((k) => value[k] !== current[k]) || value.days.join() !== current.days.join());
  await kvSet(key.schedule(ws), { ...value, armedAt: restart ? now.toISOString() : armedAt || null, updatedAt: now.toISOString(), updatedBy: by }, by);
  return getSchedule(ws);
}

// ---------- days ----------

export const getDays = async (ws) => (await kvGet(key.days(ws)))?.days || [];
async function saveDay(ws, day) {
  const days = (await getDays(ws)).filter((d) => d.id !== day.id);
  day.totals = dayTotals(day.rounds);
  await kvSet(key.days(ws), { days: [day, ...days].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, KEEP_DAYS) });
}
const activeDay = (days) => days.find((d) => d.status === 'running') || null;
// A run someone stopped does not use up the day's scheduled run.
const doneToday = (days, day) => days.some((d) => d.day === day && !(d.manual && d.status === 'stopped'));

function newDay(s, day, days, { manual = false, by = null, now }) {
  const n = days.filter((d) => d.day === day).length + 1;
  return { id: n === 1 ? day : `${day}-${n}`, day, status: 'running', reason: null, manual, by, target: s.target, targetMax: Math.max(s.targetMax || 0, s.target), saveMode: s.saveMode, startedAt: now.toISOString(), finishedAt: null, rounds: [] };
}

const fail = (message, status) => { const e = new Error(message); e.status = status; return e; };

/** "Run now": start a day by hand (also when the schedule is off). */
export async function runNow(ws, by = null, deps = {}) {
  assertNotLocalSafe('starting the daily lead schedule');
  const now = deps.now || new Date();
  const days = await getDays(ws);
  if (activeDay(days)) throw fail('Today\'s run is already going.', 409);
  const s = await getSchedule(ws);
  const day = newDay(s, zoned(now, s.timezone).day, days, { manual: true, by, now });
  await saveDay(ws, day);
  await tickWorkspace(ws, deps);
  return (await getDays(ws)).find((d) => d.id === day.id);
}

/** Stop the day that is running (its current round stops too; leads researched so far are kept). */
export async function stopNow(ws, by = null, deps = {}) {
  assertNotLocalSafe('stopping the live daily lead schedule');
  const day = activeDay(await getDays(ws));
  if (!day) throw fail('Nothing is running.', 409);
  day.stopRequested = by || 'user';
  await saveDay(ws, day);
  const last = day.rounds[day.rounds.length - 1];
  if (last && last.status === 'running') await (deps.jobs || await realJobs()).cancelJob(last.jobId);
  await tickWorkspace(ws, deps);
  return (await getDays(ws)).find((d) => d.id === day.id);
}

// ---------- the loop ----------

const realJobs = async () => { const m = await import('../../jobs.js'); return { createLenderJob: m.createLenderJob, cancelJob: m.cancelJob }; };

/** Limits of the Paid APIs page that would leave the next leads half researched. */
async function paidLimits(s) {
  const p = await import('../../paid/index.js');
  const [settings, usage] = await Promise.all([p.getPaidSettings(), p.paidUsageReport()]);
  const on = engineSwitches(s);
  const out = [];
  const check = (id, needed, room) => {
    const c = settings[id]; const u = usage.providers[id];
    if (!needed || !c?.enabled) return; // switched off on purpose: runs go on with the free sources
    const used = (x) => (p.PROVIDERS[id].unit === 'checks' ? x.calls : x.costUsd);
    for (const [k, w] of [['dailyLimit', 'today'], ['monthlyLimit', 'month']]) {
      if (c[k] != null && used(u[w]) + room > c[k]) { out.push(`The ${p.PROVIDERS[id].label} ${k === 'dailyLimit' ? 'daily' : 'monthly'} limit on the Paid APIs page was reached.`); return; }
    }
  };
  check('millionverifier', on.emailChecks, 10);
  check('dataforseo', on.dataForSeo, 0.1);
  return out;
}

async function roundRows(ws, jobId) {
  const db = leadDb();
  return db.configured ? db.jobRows(ws, jobId) : [];
}

const tag = (ws, day, r) => `sched-${ws.slice(0, 8)}-${day.id}-r${r.n}-t${r.try}`;

async function startRound(ws, s, day, round, deps) {
  const { createLenderJob } = deps.jobs || await realJobs();
  round.jobId = tag(ws, day, round);
  round.status = 'running';
  if (!day.rounds.includes(round)) day.rounds.push(round);
  // The plan is saved first: a crash before the job exists is repaired by the next tick (same id).
  await saveDay(ws, day);
  const t = dayTotals(day.rounds);
  const input = {
    name: `${day.id}-daily-r${round.n}`, states: round.states, counties: [], limit: round.limit, from: null, onlyGold: false,
    timeBudgetMin: ROUND_MINUTES, grokMode: s.grokMode, skipKnown: true, grokDiscover: false, grokDiscoverDays: 7, useGrokCandidates: true,
    scheduled: { day: day.id, round: round.n, try: round.try, source: round.source, cities: round.cities, engine: engineSwitches(s), goodRule: goodRule(s),
      ...(s.saveMode === 'good' ? { goodOnly: { grades: s.grades, required: s.required } } : {}),
      cap: { usd: Math.max(0, s.maxSpendUsd - t.usd), checks: Math.max(0, s.maxEmailChecks - t.checks) } },
  };
  try {
    await createLenderJob({ workspaceUuid: ws, createdBy: day.by || 'daily schedule', input, id: round.jobId, folder: input.name });
  } catch (e) {
    if (e?.code !== 11000) throw e; // already created (another server, or before a crash): the next tick follows it
  }
}

async function settleRound(ws, s, day, round, job, deps) {
  const now = deps.now || new Date();
  const stats = job.stats || {};
  const rows = await (deps.rows || roundRows)(ws, round.jobId);
  const spend = spendOf(stats.spend);
  Object.assign(round, {
    status: job.status, error: job.error || null, missing: stats.missing?.length ? stats.missing : null, resumed: Boolean(stats.resumed),
    checked: stats.lenders || 0, saved: rows.filter((r) => !r.blocked).length, hidden: rows.filter((r) => r.blocked === NOT_GOOD).length, good: rows.filter((r) => isGoodLead(r, s)).length,
    missingPoints: missingPoints(rows.map((r) => (r.blocked === NOT_GOOD ? { ...r, blocked: null } : r)), s), usd: spend.usd, checks: spend.checks, worth: stats.worth || null, minutes: Math.round((stats.elapsedMs || 0) / 60000), finishedAt: job.finishedAt || now.toISOString(),
  });
  if (job.status === 'completed' && !round.missing) {
    const cursor = (await kvGet(key.cursor(ws))) || {};
    await kvSet(key.cursor(ws), advanceCursor(cursor, round, { found: stats.found ?? stats.lenders ?? 0, complete: Boolean(stats.discoverDone) }, now));
  }
}

/** One step for one workspace. Returns what it did (tests, logs). */
async function step(ws, deps = {}) {
  const now = deps.now || new Date();
  const [s, days] = await Promise.all([getSchedule(ws), getDays(ws)]);
  let day = activeDay(days);
  if (!day) {
    const due = dueToday(s, now);
    if (!due || doneToday(days, due)) return 'idle';
    day = newDay(s, due, days, { now });
  }
  const finish = async (status, reason) => {
    Object.assign(day, { status, reason, finishedAt: now.toISOString() });
    await saveDay(ws, day);
    return `day ${status}`;
  };

  const last = day.rounds[day.rounds.length - 1];
  if (last?.status === 'running') {
    const job = await jobsRepo.get(ws, last.jobId);
    if (!job) { await startRound(ws, s, day, last, deps); return 'round repaired'; }
    if (['queued', 'running'].includes(job.status)) return 'working';
    await settleRound(ws, s, day, last, job, deps);
    await saveDay(ws, day);
    if (day.stopRequested) return finish('stopped', 'Stopped by a user.');
    if ((job.status === 'interrupted' || /^stalled/.test(job.error || '')) && last.try < MAX_TRIES) {
      const why = stopReason(day, s, { now });
      if (why) return finish(why.status, why.reason);
      // The server restarted, or the run got stuck: same round again. Its files are reused when they survived; paid answers always are.
      await startRound(ws, s, day, { n: last.n, try: last.try + 1, source: last.source, states: last.states, cities: last.cities, limit: last.limit, startedAt: now.toISOString() }, deps);
      return 'round retried';
    }
  }
  if (day.stopRequested) return finish('stopped', 'Stopped by a user.');
  if (!s.enabled && !day.manual) return finish('stopped', 'The schedule was turned off.');
  const why = stopReason(day, s, { now, limits: await (deps.limits || paidLimits)(s) });
  if (why) return finish(why.status, why.reason);
  const source = nextSource(s, (await kvGet(key.cursor(ws))) || {}, now);
  if (!source) return finish('stopped', 'No new lenders are left in these states for now. The sources are read again after 14 days.');
  const t = dayTotals(day.rounds);
  const round = { n: (last?.n || 0) + 1, try: 1, ...source, limit: roundLimit({ target: day.targetMax || day.target, good: t.good, saved: t.saved + t.hidden }), startedAt: now.toISOString() };
  await startRound(ws, s, day, round, deps);
  return `round ${round.n} started`;
}

// One step at a time per workspace ("Run now" and the timer can arrive together).
const chain = new Map();
export function tickWorkspace(ws, deps = {}) {
  const run = (chain.get(ws) || Promise.resolve()).catch(() => {}).then(() => step(ws, deps));
  chain.set(ws, run);
  return run;
}

let ticking = false;
/** One step for every workspace. Never throws; one workspace's problem doesn't stop the others. */
export async function tick(deps = {}) {
  if (ticking || localSafe()) return;
  ticking = true;
  try {
    for (const w of await col('workspaces').find({}).toArray()) {
      try {
        const did = await tickWorkspace(w.uuid, deps);
        if (!['idle', 'working'].includes(did)) console.log(`lead schedule (${w.name}): ${did}`);
      } catch (e) { st.lastError = { at: new Date().toISOString(), message: String(e.message).slice(0, 300) }; console.error(`lead schedule (${w.name}):`, e.message); }
    }
    st.lastTick = new Date().toISOString();
  } catch (e) { st.lastError = { at: new Date().toISOString(), message: String(e.message).slice(0, 300) }; } finally { ticking = false; }
}

export function startScheduler({ everyMs = 30000 } = {}) {
  if (st.timer || process.env.LEAD_SCHEDULER === 'off' || localSafe()) return false;
  st.timer = setInterval(() => { tick(); }, everyMs);
  setTimeout(() => { tick(); }, 5000).unref?.();
  return true;
}
export function stopScheduler() { clearInterval(st.timer); st.timer = null; }

/** Everything the page shows. */
export async function scheduleView(ws, now = new Date()) {
  const [schedule, days] = await Promise.all([getSchedule(ws), getDays(ws)]);
  const today = zoned(now, schedule.timezone).day;
  const { armedAt: _a, ...out } = schedule;
  const running = activeDay(days);
  // What the round that is going does right now ("Finding owners: 12 of 40").
  const round = running?.rounds[running.rounds.length - 1];
  const stats = round?.status === 'running' ? (await jobsRepo.get(ws, round.jobId).catch(() => null))?.stats : null;
  if (stats) running.now = { doing: stats.doing || null, found: stats.found ?? null, worth: stats.worth || null };
  return { schedule: out, today, next: nextStart(schedule, now, doneToday(days, today)), running, days, scheduler: { on: Boolean(st.timer), lastTick: st.lastTick, lastError: st.lastError } };
}
