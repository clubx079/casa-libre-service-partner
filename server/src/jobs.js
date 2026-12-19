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
import { baseLeadFromPlace } from './enrich/index.js';
import { worthCounts } from './paid/worth.js';
import { runBusinessEngine, mergeReenriched, slimLead } from './business/engine.js';
import { placeOutsideCountry, majorityCountry } from './business/country.js';
import { rootDomain } from './extract.js';
import * as enrichModule from './lender/enrich.js';
import { progressText, directoryProgress, watchRun } from './lender/progress.js';
import { assertNotLocalSafe, localSafe, LocalSafeError } from './localSafe.js';

// One business lead through the engine (website, owner, contacts): the lender engine's per-lead budget.
const ENRICH_TIMEOUT_MS = Number(process.env.BUSINESS_TIMEOUT_MS) || 180000;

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
  return { discovered: 0, enriched: 0, qualified: 0, skipped: 0, outsideCountry: 0, withEmail: 0, withDecisionMaker: 0, withOwnerConfirmed: 0, withDecisionMakerEmail: 0, withPhone: 0, withWhatsApp: 0, withLinkedIn: 0, startedAt: null, elapsedMs: 0, stopReason: null };
}

/**
 * The lead counters of a search, counted like lender leads: owner named (a decision maker or main contact),
 * owner confirmed (2+ independent sources), owner email = a REAL address only (published or mailbox-confirmed;
 * the engine never stores a guess), owner LinkedIn, phone, WhatsApp.
 */
export function countLead(stats, lead, sign = 1) {
  if (lead.email) stats.withEmail += sign;
  if (lead.decisionMaker) stats.withDecisionMaker += sign;
  if (lead.decisionMaker?.confirmed) stats.withOwnerConfirmed = (stats.withOwnerConfirmed || 0) + sign;
  if (lead.decisionMaker?.email) stats.withDecisionMakerEmail += sign;
  if (lead.phone) stats.withPhone += sign;
  if (lead.whatsapp?.length) stats.withWhatsApp = (stats.withWhatsApp || 0) + sign;
  if (lead.decisionMaker?.linkedin) stats.withLinkedIn += sign;
}

/** Lead counters recomputed from the saved leads (after a re-enrich). */
export function leadCounters(leads) {
  const s = { withEmail: 0, withDecisionMaker: 0, withOwnerConfirmed: 0, withDecisionMakerEmail: 0, withPhone: 0, withWhatsApp: 0, withLinkedIn: 0, outsideCountryLeads: 0 };
  for (const l of leads) { countLead(s, l); if (l.outsideCountry) s.outsideCountryLeads += 1; }
  return s;
}

/** Engine options for a search's checkboxes (verify emails, find LinkedIn). */
function engineOptions(o = {}) {
  const out = {};
  if (o.verifyEmails === false) {
    out.mv = async () => 'unknown';
    out.smtp = async (_d, emails) => Object.fromEntries(emails.map((e) => [e, 'unknown']));
  }
  if (o.findLinkedIn === false) out.skip = { linkedin: true, mentions: true };
  return out;
}

export async function createJob({ workspaceUuid, createdBy, category, location, target, options }) {
  assertNotLocalSafe('starting a search');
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
  if (l.kind === 'reenrich') return cancelReenrich(jobId);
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
  try { await (job.type === 'lender' ? runLenderJob(job) : job.type === 'reenrich' ? runReenrichJob(job) : runJob(job)); } finally { running = false; currentJobId = null; pump(); }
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
    const country = geo?.countryCode || null;
    stats.spend = {};
    let outsideLogged = 0;

    const onPlace = async (place, source) => {
      if (done()) return;
      const key = dedupeKey(place);
      if (seen.has(key)) return;
      seen.add(key);
      stats.discovered += 1;
      // Places outside the searched country (Maps answers "plomero" in Asunción with plumbers in Florida).
      const where = placeOutsideCountry(place, geo);
      if (where.outside) {
        stats.skipped += 1; stats.outsideCountry += 1;
        if (outsideLogged++ < 20) log(`left out ${place.name}: outside ${country} (${where.country ? `in ${where.country}, ` : ''}${where.basis})`);
        pushStats();
        return;
      }
      pushStats();
      // Backpressure: don't let discovery run far ahead of enrichment.
      while (limit.pendingCount > config.enrichConcurrency * 2 && !done()) await new Promise((r) => setTimeout(r, 200));
      tasks.push(limit(async () => {
        if (done()) return;
        let lead;
        try {
          const base = baseLeadFromPlace({ ...place, source }, { country });
          // Same engine and rules as lender leads (src/business/engine.js).
          lead = (await withTimeout(
            runBusinessEngine(base, { country, city, spend: stats.spend, ...engineOptions(o) }),
            ENRICH_TIMEOUT_MS, () => `timed out after ${ENRICH_TIMEOUT_MS / 1000}s`,
          )).lead;
        } catch (e) {
          log(`research failed for ${place.name}: ${e.message}`);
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
        stats.qualified += 1;
        countLead(stats, lead);
        const id = await leadsRepo.insert(job.workspaceUuid, job.id, lead);
        emit({ type: 'lead', lead: slimLead({ id, ...lead }) });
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
    if (stats.outsideCountry) log(`left out ${stats.outsideCountry} places outside ${country}`);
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
    // Keep logs around briefly for late viewers, then free memory (unless a re-enrich took the entry over).
    setTimeout(() => { if (live.get(job.id) === l) live.delete(job.id); }, 10 * 60 * 1000).unref?.();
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

/** Pipeline options for a round of the daily schedule (input.scheduled, set by src/lender/schedule only). */
export function scheduledEngine(sc) {
  if (!sc) return {};
  const e = sc.engine || {};
  const discover = { fillNoWebsite: false, ...(sc.source === 'maps' ? { sources: ['maps'], mapsCities: sc.cities || [] } : {}) };
  const noMv = e.emailChecks === false ? { mv: async () => 'unknown', verifyBusiness: false } : {};
  return {
    stageOpts: { discover, signals: { skip: e.skipSignals || [] }, contacts: noMv },
    ...(e.people === false ? { stages: LENDER_STAGES.filter((x) => x !== 'people') } : {}),
    ...(e.dataForSeo === false ? { paidSignals: async (l) => l } : {}),
    spendCap: sc.cap || null,
    enrichAll: Boolean(e.enrichAll),
    goodRule: sc.goodRule || null,
  };
}

export async function createLenderJob({ workspaceUuid, createdBy, input, id = null, folder: fixedFolder = null }) {
  assertNotLocalSafe('starting a lender run');
  const { runDirFor, runsDir } = await import('./lender/export.js');
  // One folder per workspace, so two workspaces can use the same run name on the same day.
  // Re-enrich runs get a time suffix: each one starts from the DB's current records (never resumes an old folder).
  const folder = fixedFolder || (input.enrich ? `${input.name}-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}` : input.name);
  const runDir = path.join(runsDir(), workspaceUuid, path.basename(runDirFor(folder)));
  const job = {
    id: id || crypto.randomUUID(),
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
    worth: worthCounts(kept), // lenders paid data was allowed for, and why not for the others (daily schedule)
    rssMb: rssMb(),
    // Daily schedule: how many lenders discovery found, whether it finished, and whether an earlier try was resumed.
    found: state?.stageStats?.discover ? (state.stageStats.discover.ran || 0) - (state.stageStats.discover.blocked || 0) : null,
    discoverDone: Boolean(state?.done?.discover),
    resumed: Boolean(state?.createdAt && Date.parse(state.createdAt) < t0 - 2000),
    missing: state?.missing?.length ? state.missing : null,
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
    if (!/^memory: /.test(entry.msg)) onLife(entry.msg);
  };
  let onLife = () => {}; // set once the run goes: every log line is a sign of life
  let watch = null; let over = false;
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
    // Live progress for the page: the stage and "12 of 40" are written while a stage runs (at most every 10 s), not
    // only when it ends, and a run in which nothing happens for a long time is ended instead of hanging for ever.
    let lastWrite = 0; let seen = null;
    const show = (stage, text, st = seen, force = false) => {
      if (over) return;
      seen = st;
      const changed = stage !== current; current = stage;
      lastStats = { ...lenderStats(st, stage, t0), doing: text };
      if (!changed && !force && Date.now() - lastWrite < 10000) return; // the minute timer writes what is skipped here
      lastWrite = Date.now();
      jobsRepo.update(job.id, { stats: lastStats }).catch(() => {});
      emit({ type: 'stats', stats: lastStats });
    };
    watch = watchRun({ stage: () => current || 'starting' });
    onLife = (msg) => { watch.touch(); const t = current === 'discover' && directoryProgress(msg); if (t) show('discover', t); };
    const pipeline = runLenderPipeline({
      name: o.name, runDir: job.runDir, states: o.states, counties: o.counties, limit: o.limit, from: o.from || null,
      seedLenders, excludeIds, candidates: picked.length ? picked.map((p) => p.lender) : null,
      enrich: Boolean(o.enrich), baseline,
      timeBudgetMs: (o.timeBudgetMin || LENDER_DEFAULTS.timeBudgetMin) * 60000,
      grok: { mode: o.grokMode || 'auto' },
      ...scheduledEngine(o.scheduled),
      isCancelled: () => l.cancelled, log,
      onStage: (stage, _s, st) => {
        if (stage === 'discover' && picked.length && st?.done?.discover) {
          const taken = picked; picked = [];
          disc.markCandidatesPicked(taken, job.id).catch((e) => log(`grok discovery: candidates not marked: ${e.message}`));
        }
        show(stage, progressText(stage), st, true);
      },
      onProgress: (stage, done, total, st) => { watch.touch(); show(stage, progressText(stage, done, total), st, done === 0); },
      onLender: () => watch.touch(),
    });
    const state = await Promise.race([pipeline, watch.stalled]);
    watch.clear(); over = true;
    if (db.configured) {
      // Three tries: a short database hiccup must not lose a finished run. A scheduled round that can't save fails,
      // so the schedule stops instead of researching leads nobody will see.
      for (let n = 1; ; n++) {
        try { const r = await db.syncRun({ runDir: job.runDir, workspaceUuid: job.workspaceUuid, jobId: job.id, goodOnly: o.scheduled?.goodOnly || null }); log(`saved ${r.lenders} lenders to the Lead Finder DB`); break; } catch (e) {
          log(`Lead Finder DB sync failed (try ${n}): ${e.message}`);
          if (n >= 3) { if (o.scheduled) throw new Error(`leads could not be saved: ${e.message}`); break; }
          await new Promise((res) => setTimeout(res, n * 5000));
        }
      }
    } else log('Lead Finder DB not configured: results are only in the run files');
    const stats = lenderStats(state, current, t0);
    const status = state.status === 'cancelled' ? 'cancelled' : 'completed';
    await jobsRepo.update(job.id, { status, stats, finishedAt: new Date().toISOString() });
    emit({ type: 'stats', stats });
    emit({ type: 'status', status });
  } catch (e) {
    over = true;
    if (e.stalled) l.cancelled = true; // whatever is still hanging stops at its next step
    await jobsRepo.update(job.id, { status: 'failed', error: e.message, finishedAt: new Date().toISOString() });
    log(`Lender run failed: ${e.message}`);
    emit({ type: 'status', status: 'failed', error: e.message });
  } finally {
    if (memTimer) clearInterval(memTimer);
    watch?.clear();
    setTimeout(() => { if (live.get(job.id) === l) live.delete(job.id); }, 10 * 60 * 1000).unref?.();
  }
}

// ---------- re-enrich saved search leads in place (job kind "reenrich") ----------
// Runs the business engine again on a finished search's saved leads, without discovery. Shares the one queue with
// searches and lender runs. Never takes from the daily lead quota (no new leads are made). Progress lives in the
// search's stats.reenrich (app_jobs.stats jsonb, no new column); the search's own status is left as it was.

const REENRICH_ACTIVE = ['queued', 'running'];

/** Is a re-enrich of this search queued or running in this process? */
export const reenrichActive = (jobId) => live.get(jobId)?.kind === 'reenrich' && live.get(jobId)?.active === true;

/** The search as the API shows it: a re-enrich marked running that no longer runs (restart) is "interrupted". */
export function withReenrichState(job) {
  const r = job?.stats?.reenrich;
  if (!r || !REENRICH_ACTIVE.includes(r.status) || reenrichActive(job.id)) return job;
  return { ...job, stats: { ...job.stats, reenrich: { ...r, status: 'interrupted' } } };
}

/**
 * Queue a re-enrich of one search. Returns { job } or { error, status }.
 */
export async function createReenrichJob({ workspaceUuid, jobId, createdBy }) {
  if (localSafe()) return { error: new LocalSafeError('re-enriching a search').message, status: 403 };
  const job = await jobsRepo.get(workspaceUuid, jobId);
  if (!job) return { error: 'Search not found', status: 404 };
  if (job.type === 'lender' || job.type === 'grok_discovery') return { error: 'Only business searches can be re-enriched here.', status: 400 };
  if (['queued', 'running'].includes(job.status)) return { error: 'This search is still running. Re-enrich it when it has finished.', status: 409 };
  if (reenrichActive(job.id)) return { error: 'A re-enrich of this search is already queued or running.', status: 409 };
  const prev = live.get(job.id);
  const entry = { emitter: prev?.emitter || new EventEmitter().setMaxListeners(50), cancelled: false, logs: prev?.logs || [], workspaceUuid, kind: 'reenrich', active: true };
  live.set(job.id, entry);
  const reenrich = { status: 'queued', queuedAt: new Date().toISOString(), by: createdBy || null, total: 0, done: 0, failed: 0 };
  await jobsRepo.update(job.id, { stats: { ...(job.stats || {}), reenrich } });
  queue.push({ id: job.id, type: 'reenrich', workspaceUuid, createdBy: createdBy || null });
  entry.emitter.emit('event', { type: 'reenrich', reenrich });
  pump();
  return { job: withReenrichState(await jobsRepo.get(workspaceUuid, job.id)) };
}

async function cancelReenrich(jobId) {
  const l = live.get(jobId);
  if (!l || l.kind !== 'reenrich' || !l.active) return false;
  l.cancelled = true;
  const idx = queue.findIndex((j) => j.id === jobId && j.type === 'reenrich');
  if (idx >= 0) {
    queue.splice(idx, 1);
    l.active = false;
    const job = await col('jobs').findOne({ id: jobId });
    const reenrich = { ...(job?.stats?.reenrich || {}), status: 'cancelled', finishedAt: new Date().toISOString() };
    await jobsRepo.update(jobId, { stats: { ...(job?.stats || {}), reenrich } });
    l.emitter.emit('event', { type: 'reenrich', reenrich });
  }
  return true;
}

/**
 * Re-enrich one search's leads. item: { id (search job id), workspaceUuid }.
 * deps (tests): { engine(lead, opts) -> { lead }, geocodeFn(location) -> geo, concurrency, timeoutMs }
 */
export async function runReenrichJob(item, deps = {}) {
  const engine = deps.engine || runBusinessEngine;
  const geocodeFn = deps.geocodeFn || geocode;
  const l = live.get(item.id) || { emitter: new EventEmitter(), cancelled: false, logs: [], kind: 'reenrich', active: true };
  if (!live.get(item.id)) live.set(item.id, l);
  const emit = (e) => l.emitter.emit('event', e);
  const log = (msg) => {
    const entry = { t: new Date().toISOString(), msg: `re-enrich: ${String(msg).slice(0, 480)}` };
    l.logs.push(entry); if (l.logs.length > 300) l.logs.shift();
    emit({ type: 'log', ...entry });
  };
  const job = await col('jobs').findOne({ id: item.id });
  if (!job) { l.active = false; return; }
  const baseStats = job.stats || {};
  const r = { status: 'running', startedAt: new Date().toISOString(), finishedAt: null, total: 0, done: 0, failed: 0, changed: 0, owners: 0, ownersConfirmed: 0, ownerEmails: 0, ownersReplaced: 0, guessedEmailsDropped: 0, outsideCountry: 0, country: null, spend: {} };
  let last = 0;
  const save = (force) => {
    if (!force && Date.now() - last < 1000) return;
    last = Date.now();
    jobsRepo.update(job.id, { stats: { ...baseStats, reenrich: r } }).catch(() => {});
    emit({ type: 'reenrich', reenrich: r });
  };
  try {
    if (l.cancelled) { r.status = 'cancelled'; return; }
    save(true);
    const leads = await leadsRepo.byJob(job.workspaceUuid, job.id);
    r.total = leads.length;
    const geo = await Promise.resolve(geocodeFn(job.location)).catch(() => null);
    const country = geo?.countryCode || majorityCountry(leads) || null;
    r.country = country;
    const city = String(job.location || '').split(',')[0].trim() || null;
    const where = geo?.countryCode ? geo : (country ? { countryCode: country } : null);
    log(`started: ${leads.length} saved leads of "${job.category}" in "${job.location}"${country ? ` (${country})` : ''}; no new discovery, the daily quota is not used`);
    const opts = engineOptions(job.options || {});
    const limit = pLimit(Math.max(1, deps.concurrency || config.enrichConcurrency));
    const timeoutMs = deps.timeoutMs || ENRICH_TIMEOUT_MS;
    await Promise.all(leads.map((old) => limit(async () => {
      if (l.cancelled) return;
      try {
        const fresh = await withTimeout(Promise.resolve(engine(old, { country, city, spend: r.spend, ...opts })), timeoutMs, `timed out after ${Math.round(timeoutMs / 1000)}s`);
        const merged = mergeReenriched(old, fresh.lead);
        // Leads outside the searched country stay, but flagged (discovery used to let them in).
        const listingPhone = (old.phones || []).find((p) => p.source === 'listing')?.e164 || null;
        const out = where ? placeOutsideCountry({ address: old.address, phone: listingPhone, lat: old.lat, lng: old.lng }, where) : { outside: false };
        merged.notes = (merged.notes || []).filter((n) => !/^outside the searched country/.test(n));
        if (out.outside) {
          merged.outsideCountry = true;
          merged.notes.push(`outside the searched country (${country})${out.country ? `: in ${out.country}` : ''} - ${out.basis}`);
          r.outsideCountry += 1;
        } else delete merged.outsideCountry;
        await leadsRepo.update(job.workspaceUuid, job.id, old.id, merged);
        r.done += 1;
        if (merged.decisionMaker) r.owners += 1;
        if (merged.decisionMaker?.confirmed) r.ownersConfirmed += 1;
        if (merged.decisionMaker?.email) r.ownerEmails += 1;
        if (['replaced', 'removed'].includes(merged.reenrich?.ownerBefore)) r.ownersReplaced += 1;
        if (merged.reenrich?.guessedEmailDropped) r.guessedEmailsDropped += 1;
        if (JSON.stringify([old.decisionMaker?.name, old.email, old.phone]) !== JSON.stringify([merged.decisionMaker?.name, merged.email, merged.phone])) r.changed += 1;
        emit({ type: 'lead', lead: slimLead({ ...merged, id: old.id }), replace: true });
      } catch (e) {
        r.failed += 1;
        log(`${old.business}: ${String(e?.message || e).split('\n')[0]}`);
      }
      save();
    })));
    r.status = l.cancelled ? 'cancelled' : 'completed';
    log(r.status === 'cancelled' ? `stopped after ${r.done} of ${r.total} leads`
      : `done: ${r.done} of ${r.total} leads re-researched (${r.owners} with an owner, ${r.ownersConfirmed} confirmed, ${r.ownerEmails} real owner emails; ${r.guessedEmailsDropped} guessed owner emails dropped; ${r.ownersReplaced} old owners replaced or removed${r.outsideCountry ? `; ${r.outsideCountry} outside ${country}, flagged` : ''}${r.failed ? `; ${r.failed} failed` : ''})`);
  } catch (e) {
    r.status = 'failed'; r.error = String(e.message).slice(0, 300);
    log(`failed: ${e.message}`);
  } finally {
    r.finishedAt = new Date().toISOString();
    // The search's lead counters follow the re-researched leads (qualified and the quota are unchanged).
    let counters = {};
    try { counters = leadCounters(await leadsRepo.byJob(job.workspaceUuid, job.id)); } catch { /* keep the old counters */ }
    await jobsRepo.update(job.id, { stats: { ...baseStats, ...counters, reenrich: r } }).catch(() => {});
    emit({ type: 'stats', stats: { ...baseStats, ...counters, reenrich: r } });
    emit({ type: 'reenrich', reenrich: r });
    l.active = false;
    setTimeout(() => { if (live.get(item.id) === l && !l.active) live.delete(item.id); }, 10 * 60 * 1000).unref?.();
  }
}
