import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import path from 'node:path';
import pLimit from 'p-limit';
import { config } from './config.js';
import { col, jobsRepo, leadsRepo, usageRepo } from './db.js';
import { geocode } from './sources/geo.js';
import { scrapeGoogleMaps } from './sources/googleMaps.js';
import { searchOsm } from './sources/osm.js';
import { searchPlacesApi } from './sources/places.js';
import { enrichPlace, leadScore } from './enrich/index.js';
import { rootDomain } from './extract.js';
import * as enrichModule from './lender/enrich.js';

const ENRICH_TIMEOUT_MS = 120000;

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(typeof message === 'function' ? message() : message)), ms); })])
    .finally(() => clearTimeout(timer));
}

// One search runs at a time across all workspaces (the scraping browser is heavy);
// the rest wait in this queue in the order they were started.
const live = new Map(); // jobId -> { emitter, cancelled, logs, workspaceUuid }
const queue = [];
let running = false;
let currentJobId = null;
const rssMb = () => Math.round(process.memoryUsage().rss / 1048576);

/** A process-level error (unhandled rejection / uncaught exception): written to the running job's log and
 *  saved on the job, so a crash or restart leaves a trace of its cause. Never throws. */
export function noteProcessProblem(kind, err) {
  try {
    const msg = `${kind}: ${String(err?.stack || err?.message || err).split(/\r?\n/).slice(0, 4).join(' | ').slice(0, 480)}`;
    const l = currentJobId ? live.get(currentJobId) : null;
    if (l) { const entry = { t: new Date().toISOString(), msg }; l.logs.push(entry); if (l.logs.length > 300) l.logs.shift(); l.emitter.emit('event', { type: 'log', ...entry }); }
    if (currentJobId) jobsRepo.update(currentJobId, { error: msg.slice(0, 500) }).catch(() => {});
  } catch { /* never throw from the handler */ }
}

export const DEFAULT_OPTIONS = {
  sources: ['google_maps', 'osm'],
  requireEmail: true,
  requirePhone: false,
  requireDecisionMaker: false,
  verifyEmails: true,
  findLinkedIn: true,
};

function emptyStats() {
  return { discovered: 0, enriched: 0, qualified: 0, skipped: 0, withEmail: 0, withDecisionMaker: 0, withDecisionMakerEmail: 0, withPhone: 0, withLinkedIn: 0, startedAt: null, elapsedMs: 0, stopReason: null };
}

export async function createJob({ workspaceUuid, createdBy, category, location, target, options }) {
  const job = {
    id: crypto.randomUUID(),
    workspaceUuid,
    createdBy: createdBy || null,
    category: String(category).trim(),
    location: String(location).trim(),
    target: Math.max(1, Math.min(10000, Number(target) || 50)),
    options: { ...DEFAULT_OPTIONS, ...(options || {}) },
    status: 'queued',
    stats: emptyStats(),
    createdAt: new Date().toISOString(),
  };
  await jobsRepo.insert(job);
  live.set(job.id, { emitter: new EventEmitter().setMaxListeners(50), cancelled: false, logs: [], workspaceUuid });
  queue.push(job);
  pump();
  return jobsRepo.get(workspaceUuid, job.id);
}

export const queuePosition = (jobId) => queue.findIndex((j) => j.id === jobId) + 1;

export function subscribe(jobId, fn) {
  const l = live.get(jobId);
  if (!l) return () => {};
  l.emitter.on('event', fn);
  return () => l.emitter.off('event', fn);
}

export function recentLogs(jobId) {
  return live.get(jobId)?.logs || [];
}

export async function cancelJob(jobId) {
  const l = live.get(jobId);
  if (!l) return false;
  l.cancelled = true;
  const idx = queue.findIndex((j) => j.id === jobId);
  if (idx >= 0) {
    queue.splice(idx, 1);
    await jobsRepo.update(jobId, { status: 'cancelled', finishedAt: new Date().toISOString() });
    l.emitter.emit('event', { type: 'status', status: 'cancelled' });
  }
  return true;
}

/** Cancel every queued or running search of a workspace (used when it is deleted). */
export async function cancelWorkspaceJobs(workspaceUuid) {
  for (const [id, l] of live) if (l.workspaceUuid === workspaceUuid) await cancelJob(id);
}

async function pump() {
  if (running || !queue.length) return;
  running = true;
  const job = queue.shift();
  currentJobId = job.id;
  try { await (job.type === 'lender' ? runLenderJob(job) : runJob(job)); } finally { running = false; currentJobId = null; pump(); }
}

export function qualifies(lead, o) {
  if (o.requireEmail && !lead.email) return false;
  if (o.requirePhone && !lead.phone) return false;
  if (o.requireDecisionMaker && !lead.decisionMaker) return false;
  return true;
}

const dedupeKey = (p) => {
  const d = p.website ? rootDomain(p.website) : null;
  return [p.name?.toLowerCase().replace(/[^a-z0-9]/g, ''), d || (p.phone || '').replace(/\D/g, '').slice(-9)].join('|');
};

async function runJob(job) {
  const l = live.get(job.id);
  const stats = { ...emptyStats(), startedAt: new Date().toISOString() };
  const t0 = Date.now();
  const emit = (e) => l.emitter.emit('event', e);
  const log = (msg) => {
    const entry = { t: new Date().toISOString(), msg };
    l.logs.push(entry); if (l.logs.length > 300) l.logs.shift();
    emit({ type: 'log', ...entry });
  };
  let lastStats = 0;
  const pushStats = (force) => {
    stats.elapsedMs = Date.now() - t0;
    if (!force && Date.now() - lastStats < 500) return;
    lastStats = Date.now();
    jobsRepo.update(job.id, { stats }).catch(() => {});
    emit({ type: 'stats', stats });
  };

  const ws = await col('workspaces').findOne({ uuid: job.workspaceUuid });
  if (!ws || l.cancelled) {
    await jobsRepo.update(job.id, { status: 'cancelled', finishedAt: new Date().toISOString() });
    emit({ type: 'status', status: 'cancelled' });
    return;
  }
  const quota = ws.dailyQuota;
  let quotaReached = false;

  await jobsRepo.update(job.id, { status: 'running', stats });
  emit({ type: 'status', status: 'running' });
  log(`Job started: "${job.category}" in "${job.location}", target ${job.target} leads`);

  const o = job.options;
  const maxDiscover = Math.max(job.target * 12, 60);
  const done = () => l.cancelled || quotaReached || stats.qualified >= job.target;
  const shouldStopDiscovery = () => done() || stats.discovered >= maxDiscover;
  const limit = pLimit(config.enrichConcurrency);
  const seen = new Set();
  const leadDomains = new Set();
  const tasks = [];

  try {
    const geo = await geocode(job.location);
    if (geo) log(`Location resolved: ${geo.displayName} (${geo.countryCode})`);
    else log('Could not geocode location; continuing with text search only');
    const city = job.location.split(',')[0].trim();

    const onPlace = async (place, source) => {
      if (done()) return;
      const key = dedupeKey(place);
      if (seen.has(key)) return;
      seen.add(key);
      stats.discovered += 1;
      pushStats();
      // Backpressure: don't let discovery run far ahead of enrichment.
      while (limit.pendingCount > config.enrichConcurrency * 2 && !done()) await new Promise((r) => setTimeout(r, 200));
      tasks.push(limit(async () => {
        if (done()) return;
        let lead;
        try {
          let stage = 'starting';
          lead = await withTimeout(
            enrichPlace({ ...place, source }, { country: geo?.countryCode, city, verify: o.verifyEmails, findLinkedIn: o.findLinkedIn, stage: (s) => { stage = s; } }),
            ENRICH_TIMEOUT_MS, () => `timed out after ${ENRICH_TIMEOUT_MS / 1000}s while ${stage}`,
          );
        } catch (e) {
          log(`enrich failed for ${place.name}: ${e.message}`);
          return;
        }
        stats.enriched += 1;
        if (done()) return;
        if (!qualifies(lead, o)) { stats.skipped += 1; pushStats(); return; }
        // One lead per company: branches of the same business share a website domain.
        if (lead.domain && leadDomains.has(lead.domain)) { stats.skipped += 1; pushStats(); return; }
        if (lead.domain) leadDomains.add(lead.domain);
        // Each saved lead takes one from the workspace's daily quota.
        if (!(await usageRepo.consume(job.workspaceUuid, quota))) {
          if (!quotaReached) log(`Daily quota of ${quota} leads reached. It resets at midnight (${config.quotaTimeZone}).`);
          quotaReached = true;
          return;
        }
        if (done()) return;
        lead.score = leadScore(lead);
        stats.qualified += 1;
        if (lead.email) stats.withEmail += 1;
        if (lead.decisionMaker) stats.withDecisionMaker += 1;
        if (lead.decisionMaker?.email) stats.withDecisionMakerEmail += 1;
        if (lead.phone) stats.withPhone += 1;
        if (lead.decisionMaker?.linkedin) stats.withLinkedIn += 1;
        const id = await leadsRepo.insert(job.workspaceUuid, job.id, lead);
        emit({ type: 'lead', lead: { id, ...lead } });
        pushStats();
      }));
    };

    const sources = o.sources?.length ? o.sources : DEFAULT_OPTIONS.sources;
    if (sources.includes('places_api') && config.googlePlacesKey && !shouldStopDiscovery()) {
      log('Searching Google Places API');
      await searchPlacesApi({ category: job.category, location: job.location, shouldStop: shouldStopDiscovery, onPlace: (p) => onPlace(p, 'google_places_api') })
        .catch((e) => log(`Places API error: ${e.message}`));
    }
    if (sources.includes('google_maps') && !shouldStopDiscovery()) {
      log('Scraping Google Maps');
      await scrapeGoogleMaps({ category: job.category, location: job.location, geo, tabs: config.mapsTabs, shouldStop: shouldStopDiscovery, onPlace: (p) => onPlace(p, 'google_maps'), onLog: log })
        .catch((e) => log(`Google Maps error: ${e.message.split('\n')[0]}`));
    }
    if (sources.includes('osm') && !shouldStopDiscovery()) {
      log('Searching OpenStreetMap');
      const places = await searchOsm({ category: job.category, geo, limit: job.target }).catch((e) => { log(`OSM error: ${e.message}`); return []; });
      log(`OpenStreetMap: ${places.length} places`);
      for (const p of places) { if (shouldStopDiscovery()) break; await onPlace(p, 'openstreetmap'); }
    }
    log('Discovery finished, waiting for enrichment');
    // Stop waiting as soon as the target is met; leftover in-flight lookups are discarded.
    const allDone = Promise.all(tasks);
    while (!done()) {
      const finished = await Promise.race([allDone.then(() => true), new Promise((r) => setTimeout(() => r(false), 500))]);
      if (finished) break;
    }

    const status = l.cancelled ? 'cancelled' : 'completed';
    if (quotaReached && !l.cancelled) stats.stopReason = 'quota';
    pushStats(true);
    await jobsRepo.update(job.id, { status, stats, finishedAt: new Date().toISOString() });
    log(status === 'cancelled' ? 'Job cancelled'
      : quotaReached ? `Stopped at ${stats.qualified}/${job.target} leads: daily quota reached`
        : `Done: ${stats.qualified}/${job.target} leads (${stats.discovered} businesses checked, ${stats.skipped} skipped by filters)`);
    emit({ type: 'status', status, stopReason: stats.stopReason });
  } catch (e) {
    pushStats(true);
    await jobsRepo.update(job.id, { status: 'failed', stats, error: e.message, finishedAt: new Date().toISOString() });
    log(`Job failed: ${e.message}`);
    emit({ type: 'status', status: 'failed', error: e.message });
  } finally {
    // Keep logs around briefly for late viewers, then free memory.
    setTimeout(() => live.delete(job.id), 10 * 60 * 1000).unref?.();
  }
}

// ---------- lender lead engine jobs (type "lender"; see ENGINE.md + src/lender/pipeline.js) ----------
// The engine writes files (runs/<workspace>/<date>-<name>/state.json, leads.csv, report.md); when a run ends the
// lenders are copied to the Lead Finder DB for that workspace (src/lender/leadDb.js). They don't use the daily lead quota. They share the one-at-a-time queue with searches.

export const LENDER_DEFAULTS = { limit: 60, timeBudgetMin: 240, grokMode: 'auto', skipKnown: true, grokDiscover: false, grokDiscoverDays: 7, useGrokCandidates: true };
const LENDER_STAGES = ['discover', 'qualify', 'signals', 'score', 'people', 'contacts', 'rescore', 'grok', 'rank'];
const US_STATE = /^[A-Z]{2}$/;

/** Validate + normalise a lender job request. Returns { error } or { value }. */
export function lenderJobInput(body = {}) {
  // Re-enrich known leads (src/lender/enrich.js): no states, no discovery; seeds come from the Lead Finder DB.
  if (body.enrich != null && body.enrich !== false) return enrichJobInput(body);
  const name = String(body.name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  if (!name) return { error: 'Give the run a short name (letters and numbers).' };
  const list = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map((x) => String(x).trim()).filter(Boolean);
  const states = list(body.states).map((s) => s.toUpperCase());
  const onlyGold = Boolean(body.onlyGold);
  if (!onlyGold && !states.length) return { error: 'Pick at least one state (for example FL, TX).' };
  if (states.some((s) => !US_STATE.test(s))) return { error: 'States must be 2-letter codes like FL, TX.' };
  const from = body.from ? String(body.from) : null;
  if (from && !LENDER_STAGES.includes(from)) return { error: `Unknown stage "${from}".` };
  const limit = Math.max(1, Math.min(1000, Math.floor(Number(body.limit) || LENDER_DEFAULTS.limit)));
  const timeBudgetMin = Math.max(5, Math.min(24 * 60, Math.floor(Number(body.timeBudgetMin) || LENDER_DEFAULTS.timeBudgetMin)));
  const grokMode = ['auto', 'manual', 'off'].includes(body.grokMode) ? body.grokMode : LENDER_DEFAULTS.grokMode;
  const skipKnown = body.skipKnown === undefined ? LENDER_DEFAULTS.skipKnown : Boolean(body.skipKnown);
  // Grok discovery: send a "find new lenders" job for these states at the start (answers become candidates for the
  // next run); use pending candidates from earlier discovery runs in this run's discovery.
  const grokDiscover = Boolean(body.grokDiscover) && !onlyGold && grokMode !== 'off';
  const days = Math.floor(Number(body.grokDiscoverDays));
  const grokDiscoverDays = Number.isFinite(days) && days >= 1 ? Math.min(90, days) : LENDER_DEFAULTS.grokDiscoverDays;
  const useGrokCandidates = body.useGrokCandidates === undefined ? LENDER_DEFAULTS.useGrokCandidates : Boolean(body.useGrokCandidates);
  return { value: { name, states, counties: list(body.counties), limit, from, onlyGold, timeBudgetMin, grokMode, skipKnown, grokDiscover, grokDiscoverDays, useGrokCandidates } };
}

/** Validate a re-enrich job (body.enrich = { grades, runs, missing, staleDays, limit }). */
export function enrichJobInput(body = {}) {
  const { enrichOptions } = enrichModule;
  const raw = body.enrich === true ? {} : body.enrich;
  const e = enrichOptions(raw && typeof raw === 'object' && raw.limit == null && body.limit != null ? { ...raw, limit: body.limit } : raw);
  if (e.error) return { error: e.error };
  const name = String(body.name || 'enrich').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'enrich';
  const timeBudgetMin = Math.max(5, Math.min(24 * 60, Math.floor(Number(body.timeBudgetMin) || LENDER_DEFAULTS.timeBudgetMin)));
  const grokMode = ['auto', 'manual', 'off'].includes(body.grokMode) ? body.grokMode : LENDER_DEFAULTS.grokMode;
  return { value: { name, states: [], counties: [], limit: e.value.limit, from: null, onlyGold: false, timeBudgetMin, grokMode, skipKnown: false, grokDiscover: false, grokDiscoverDays: LENDER_DEFAULTS.grokDiscoverDays, useGrokCandidates: false, enrich: e.value } };
}

export async function createLenderJob({ workspaceUuid, createdBy, input }) {
  const { runDirFor, runsDir } = await import('./lender/export.js');
  // One folder per workspace, so two workspaces can use the same run name on the same day.
  // Re-enrich runs get a time suffix: each one starts from the DB's current records (never resumes an old folder).
  const folder = input.enrich ? `${input.name}-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}` : input.name;
  const runDir = path.join(runsDir(), workspaceUuid, path.basename(runDirFor(folder)));
  const job = {
    id: crypto.randomUUID(),
    type: 'lender',
    workspaceUuid,
    createdBy: createdBy || null,
    category: `Lenders: ${input.name}`,
    location: input.enrich ? `re-enrich ${input.enrich.grades.join('/')}${input.enrich.runs ? ` from ${input.enrich.runs}` : ''}` : input.onlyGold ? 'gold set' : input.states.join(', '),
    target: input.limit,
    options: input,
    runDir,
    status: 'queued',
    stats: { lenders: 0, kept: 0, blocked: 0, gradeA: 0, gradeB: 0, gradeC: 0, withDecisionMaker: 0, stage: null, startedAt: null, elapsedMs: 0 },
    createdAt: new Date().toISOString(),
  };
  await jobsRepo.insert(job);
  live.set(job.id, { emitter: new EventEmitter().setMaxListeners(50), cancelled: false, logs: [], workspaceUuid });
  queue.push(job);
  pump();
  return jobsRepo.get(workspaceUuid, job.id);
}

function lenderStats(state, stage, t0) {
  const ls = state?.lenders || [];
  const kept = ls.filter((l) => !l.blocked);
  return {
    lenders: ls.length, kept: kept.length, blocked: ls.length - kept.length,
    gradeA: kept.filter((l) => l.score?.grade === 'A').length,
    gradeB: kept.filter((l) => l.score?.grade === 'B').length,
    gradeC: kept.filter((l) => l.score?.grade === 'C').length,
    withDecisionMaker: kept.filter((l) => l.decisionMaker).length,
    spend: state?.spend || null, // paid API use of this run (src/paid)
    rssMb: rssMb(),
    stage, startedAt: new Date(t0).toISOString(), elapsedMs: Date.now() - t0,
  };
}

async function runLenderJob(job) {
  const l = live.get(job.id);
  const t0 = Date.now();
  const emit = (e) => l.emitter.emit('event', e);
  const log = (msg) => {
    const entry = { t: new Date().toISOString(), msg: String(msg).slice(0, 500) };
    l.logs.push(entry); if (l.logs.length > 300) l.logs.shift();
    emit({ type: 'log', ...entry });
  };
  if (l.cancelled) return;
  await jobsRepo.update(job.id, { status: 'running', stats: lenderStats(null, 'starting', t0) });
  emit({ type: 'status', status: 'running' });
  const o = job.options || {};
  let memTimer = null;
  try {
    const { runLenderPipeline } = await import('./lender/pipeline.js');
    let seedLenders = null;
    if (o.onlyGold) seedLenders = (await import('./lender/eval/run.js')).goldSeeds();
    const { leadDb } = await import('./lender/leadDb.js');
    const db = leadDb();
    let baseline = null;
    if (o.enrich) {
      if (!db.configured) throw new Error('Re-enrich needs the Lead Finder DB (LEADFINDER_DB_URL / LEADFINDER_DB_SECRET_KEY).');
      const { seedsFromRows } = enrichModule;
      const rows = await db.enrichRows(job.workspaceUuid);
      const picked = seedsFromRows(rows, o.enrich);
      seedLenders = picked.seeds; baseline = picked.baseline;
      try {
        const { seedPaidFromLeads } = await import('./lender/paidSignals.js');
        const n = await seedPaidFromLeads(picked.seeds);
        if (n) log(`re-enrich: ${n} owner emails already checked, not paid for again`);
      } catch (err) { log(`re-enrich: saved email checks not loaded: ${err.message}`); }
      const e = o.enrich;
      log(`re-enrich: ${picked.seeds.length} of ${rows.length} leads picked (grades ${e.grades.join('/')}${e.runs ? `, runs ${e.runs}*` : ''}${e.missing.length ? `, missing ${e.missing.join('/')}` : ''}, not enriched in the last ${e.staleDays} days, limit ${e.limit})`);
      if (!seedLenders.length) {
        const stats = lenderStats(null, 'done', t0);
        await jobsRepo.update(job.id, { status: 'completed', stats, finishedAt: new Date().toISOString() });
        log('re-enrich: nothing to do');
        emit({ type: 'status', status: 'completed' });
        return;
      }
    }
    let excludeIds = null;
    if (o.skipKnown && !o.onlyGold && !o.from && db.configured) {
      try { excludeIds = await db.knownIds(job.workspaceUuid); log(`skipping ${excludeIds.size} known lender keys (ids, websites, names, phones) in this workspace`); } catch (e) { log(`could not read known lenders: ${e.message}`); }
    }
    // Grok discovery (see src/lender/grokDiscovery.js): pending candidates from earlier discovery runs join this
    // run's discovery; optionally a new discovery job is sent now (its answers are for the next run).
    const disc = await import('./lender/grokDiscovery.js');
    let picked = [];
    if (o.useGrokCandidates !== false && !o.onlyGold && !o.from && !o.enrich) {
      try {
        picked = await disc.pendingCandidates(job.workspaceUuid, { states: o.states, limit: 100, excludeIds });
        if (picked.length) log(`grok discovery: ${picked.length} pending candidate lenders join this run's discovery`);
      } catch (e) { log(`grok discovery: could not read candidates: ${e.message}`); }
    }
    if (o.grokDiscover && !o.onlyGold && o.grokMode !== 'off') {
      try {
        const r = await disc.startGrokDiscovery({ workspaceUuid: job.workspaceUuid, createdBy: job.createdBy, input: { states: o.states, sinceDays: o.grokDiscoverDays }, mode: o.grokMode === 'manual' ? 'manual' : 'auto', fromJobId: job.id, log });
        log(r.status === 'waiting_manual' ? `grok discovery ${r.id}: written for pasting into Grok (Lender leads page)` : r.status === 'failed' ? `grok discovery not sent: ${r.error}` : `grok discovery ${r.id} sent; new lenders join the next run`);
      } catch (e) { log(`grok discovery not started: ${e.message}`); }
    }
    let current = null;
    let lastStats = lenderStats(null, 'starting', t0);
    let tick = 0;
    // Memory every minute on the job (stats.rssMb) and in the log every 5 minutes, so an out-of-memory
    // restart shows its trend before it happens.
    memTimer = setInterval(() => {
      lastStats = { ...lastStats, rssMb: rssMb(), elapsedMs: Date.now() - t0 };
      jobsRepo.update(job.id, { stats: lastStats }).catch(() => {});
      if (++tick % 5 === 0) log(`memory: ${lastStats.rssMb} MB`);
    }, 60000);
    memTimer.unref?.();
    const state = await runLenderPipeline({
      name: o.name, runDir: job.runDir, states: o.states, counties: o.counties, limit: o.limit, from: o.from || null,
      seedLenders, excludeIds, candidates: picked.length ? picked.map((p) => p.lender) : null,
      enrich: Boolean(o.enrich), baseline,
      timeBudgetMs: (o.timeBudgetMin || LENDER_DEFAULTS.timeBudgetMin) * 60000,
      grok: { mode: o.grokMode || 'auto' },
      isCancelled: () => l.cancelled, log,
      onStage: (stage, _s, st) => {
        if (stage === 'discover' && picked.length && st?.done?.discover) {
          const taken = picked; picked = [];
          disc.markCandidatesPicked(taken, job.id).catch((e) => log(`grok discovery: candidates not marked: ${e.message}`));
        }
        current = stage;
        const stats = lenderStats(st, stage, t0);
        lastStats = stats;
        jobsRepo.update(job.id, { stats }).catch(() => {});
        emit({ type: 'stats', stats });
      },
      onLender: () => {},
    });
    if (db.configured) {
      try { const r = await db.syncRun({ runDir: job.runDir, workspaceUuid: job.workspaceUuid, jobId: job.id }); log(`saved ${r.lenders} lenders to the Lead Finder DB`); } catch (e) { log(`Lead Finder DB sync failed: ${e.message}`); }
    } else log('Lead Finder DB not configured: results are only in the run files');
    const stats = lenderStats(state, current, t0);
    const status = state.status === 'cancelled' ? 'cancelled' : 'completed';
    await jobsRepo.update(job.id, { status, stats, finishedAt: new Date().toISOString() });
    emit({ type: 'stats', stats });
    emit({ type: 'status', status });
  } catch (e) {
    await jobsRepo.update(job.id, { status: 'failed', error: e.message, finishedAt: new Date().toISOString() });
    log(`Lender run failed: ${e.message}`);
    emit({ type: 'status', status: 'failed', error: e.message });
  } finally {
    if (memTimer) clearInterval(memTimer);
    setTimeout(() => live.delete(job.id), 10 * 60 * 1000).unref?.();
  }
}
