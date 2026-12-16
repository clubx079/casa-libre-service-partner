// Lender pipeline: discover → qualify → signals → score → people → contacts → rescore → grok → rank.
// State is saved to runs/<YYYY-MM-DD>-<name>/state.json after every stage (and every few lenders), so a run
// resumes where it stopped and single stages can be re-run (`from: 'signals'`). Stage modules (builders A/B/C)
// are imported dynamically; a missing module is noted and skipped.
import fs from 'node:fs';
import pLimit from 'p-limit';
import { newLender, mergeLenders } from './schema.js';
import { knownMatch, knownKeys } from './known.js';
import { HOPELESS_CAPS } from '../paid/gate.js';
import { canStillBeGood, worthCounts } from '../paid/worth.js';
import { runDirFor, loadState, saveState, writeOutputs } from './export.js';

export const PIPELINE_STAGES = ['discover', 'qualify', 'signals', 'score', 'people', 'contacts', 'rescore', 'grok', 'rank'];

// Where each builder's stage function lives (first existing export wins).
export const STAGE_MODULES = {
  discoverLenders: ['./sources/index.js'],
  qualifyLender: ['./qualify.js'],
  collectSignals: ['./signals/index.js'],
  scoreLender: ['./score.js'],
  findDecisionMaker: ['./people/index.js'],
  findContacts: ['./contacts/index.js'],
  recomputeDecisionMaker: ['./people/index.js'],
};

const STAGE_FN = {
  discover: 'discoverLenders', qualify: 'qualifyLender', signals: 'collectSignals', score: 'scoreLender',
  people: 'findDecisionMaker', contacts: 'findContacts', rescore: 'scoreLender',
};

export const DEFAULT_CONCURRENCY = { qualify: 6, signals: 3, score: 8, people: 5, contacts: 5, rescore: 8 };
export const DEFAULT_LENDER_TIMEOUT_MS = { qualify: 120000, signals: 240000, score: 60000, people: 300000, contacts: 300000, rescore: 60000 };

/** Load the stage functions; `overrides` (tests) win. Returns { fns, missing }. */
export async function loadStageFns(overrides = {}) {
  const fns = {};
  const missing = [];
  for (const [fn, paths] of Object.entries(STAGE_MODULES)) {
    if (overrides[fn] !== undefined) { fns[fn] = overrides[fn]; if (!overrides[fn]) missing.push(fn); continue; }
    if (overrides.__noDynamic) { fns[fn] = null; missing.push(fn); continue; }
    let found = null;
    for (const p of paths) {
      try { const m = await import(p); if (typeof m[fn] === 'function') { found = m[fn]; break; } } catch (e) {
        if (e?.code !== 'ERR_MODULE_NOT_FOUND') missing.push(`${fn} (${String(e.message).split('\n')[0].slice(0, 120)})`);
      }
    }
    fns[fn] = found;
    if (!found && !missing.some((x) => x.startsWith(fn))) missing.push(fn);
  }
  return { fns, missing };
}

function withTimeout(promise, ms, msg) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(msg)), ms); })]).finally(() => clearTimeout(t));
}

function newState({ name, runDir, opts }) {
  const now = new Date().toISOString();
  return { version: 1, name, runDir, createdAt: now, updatedAt: now, status: 'running', stopReason: null, opts, done: {}, stageStats: {}, discoverStats: null, missing: [], lenders: [], grok: { batches: [] }, eval: null };
}

/**
 * Run (or resume) the lender pipeline.
 * opts:
 *  name (required), states, counties, limit (60), runDir (default runs/<date>-<name>)
 *  stages: subset of PIPELINE_STAGES to run (default all); from: re-run this stage and everything after it
 *  seedLenders: records to start from instead of discovery (--only-gold)
 *  candidates: extra lender records added to discovery (Grok discovery candidates; see grokDiscovery.js)
 *  enrich: seeds are leads we already have (enrich.js): their stage stamps are kept (cleared ones re-run), and
 *    baseline (Map id -> stored record) is merged back after the contacts stage so nothing known is lost
 *  concurrency: number or { stage: n }; lenderTimeoutMs: number or { stage: ms }
 *  timeBudgetMs: stop starting new work after this; signal (AbortSignal) / isCancelled(): cancellation
 *  stageOpts: { discover: {...}, qualify: { llm:false }, ... } passed to the stage functions
 *  grok: { mode: 'auto'|'webhook'|'manual'|'off', batchSize }
 *  spendCap: { usd, checks } this run may spend on paid APIs (daily schedule); on top of the Paid APIs page limits
 *  enrichAll: every kept lead gets the full research (people, contacts), not only the well-fitting ones
 *  goodRule: { grades, required, minPoints } paid calls only for lenders that can still become a good lead by this
 *    rule (src/paid/worth.js); the others keep what the free research found. Best fit first, so a limit hits the weakest
 *  modules: stage function overrides (tests); log(msg); onLender(lender, stage); onStage(stage, stats, state)
 *  onProgress(stage, done, total, state): when a stage starts and after every lender of it
 * Returns the final state.
 */
export async function runLenderPipeline(opts = {}) {
  // Paid API spend of this run collects in state.spend (src/paid: limits, cache, usage).
  const { withRunSpend } = await import('../paid/index.js');
  const holder = { target: null, cap: opts.spendCap || null, enrichAll: Boolean(opts.enrichAll), goodRule: opts.goodRule || null };
  return withRunSpend(holder, () => runPipeline(opts, holder));
}

async function runPipeline(opts, spendHolder) {
  const {
    name, states = [], counties = [], limit = 60, stages = null, from = null, seedLenders = null, candidates = null,
    timeBudgetMs = null, signal = null, isCancelled = () => false, stageOpts = {}, grok = {},
    modules = {}, log = () => {}, onLender = () => {}, onStage = () => {}, onProgress = () => {}, excludeIds = null,
    enrich = false, baseline = null, goodRule = null,
  } = opts;
  if (!name) throw new Error('run name required');
  if (from && !PIPELINE_STAGES.includes(from)) throw new Error(`unknown stage "${from}" (one of ${PIPELINE_STAGES.join(', ')})`);
  const runDir = opts.runDir || runDirFor(name);
  fs.mkdirSync(runDir, { recursive: true });
  const t0 = Date.now();

  let state = loadState(runDir);
  const runOpts = { states, counties, limit, onlyGold: Boolean(seedLenders) && !enrich, ...(enrich ? { enrich: true } : {}) };
  if (state) {
    log(`Resuming run ${runDir} (${state.lenders.length} lenders; done: ${Object.keys(state.done || {}).join(', ') || 'nothing'})`);
    state.status = 'running'; state.stopReason = null; state.runDir = runDir;
  } else {
    state = newState({ name, runDir, opts: runOpts });
    log(`New run ${runDir}`);
  }
  const forced = new Set();
  if (from) {
    for (const s of PIPELINE_STAGES.slice(PIPELINE_STAGES.indexOf(from))) { delete state.done[s]; forced.add(s); }
    log(`Re-running from "${from}"`);
  }
  state.spend = state.spend || {};
  spendHolder.target = state.spend;
  const save = () => { try { saveState(runDir, state); } catch (e) { log(`could not save state: ${e.message}`); } };

  const { fns, missing } = await loadStageFns(modules);
  state.missing = missing;
  if (missing.length) log(`Stage modules not available (skipped): ${missing.join(', ')}`);

  const cancelled = () => Boolean(signal?.aborted) || Boolean(isCancelled());
  const outOfTime = () => timeBudgetMs != null && Date.now() - t0 > timeBudgetMs;
  const shouldStop = () => cancelled() || outOfTime();
  const conc = (s) => Math.max(1, typeof opts.concurrency === 'number' ? opts.concurrency : opts.concurrency?.[s] || DEFAULT_CONCURRENCY[s] || 4);
  const tmo = (s) => (typeof opts.lenderTimeoutMs === 'number' ? opts.lenderTimeoutMs : opts.lenderTimeoutMs?.[s] || DEFAULT_LENDER_TIMEOUT_MS[s] || 120000);
  const want = (s) => !stages || stages.includes(s) || s === 'rank';
  // LENDER_LLM=false turns off every Claude call (qualify fallback, people extraction, why-fit sentence).
  const noLlm = process.env.LENDER_LLM === 'false' ? { llm: false } : {};
  const sOpts = (s) => ({ log: (m) => log(`${s}: ${m}`), onLog: (m) => log(`${s}: ${m}`), shouldStop, ...noLlm, ...(stageOpts[s] || {}) });

  // ---- per-lender stage runner ----
  async function perLender(stage, fn, { filter = () => true, stamp = stage, bestFirst = false } = {}) {
    const stats = { in: 0, ran: 0, errors: 0, skipped: 0, ms: 0 };
    const started = Date.now();
    const pool = state.lenders.filter((l) => !l.blocked && filter(l));
    stats.in = pool.length;
    const todo = pool.filter((l) => forced.has(stage) || !l.stages?.[stamp]);
    stats.skipped = pool.length - todo.length;
    if (bestFirst) todo.sort((a, b) => (b.score?.points ?? 0) - (a.score?.points ?? 0));
    let visited = 0;
    onProgress(stage, 0, todo.length, state);
    const limitFn = pLimit(conc(stage));
    let sinceSave = 0; let lastSave = Date.now();
    let interrupted = false;
    await Promise.all(todo.map((l) => limitFn(async () => {
      if (shouldStop()) { interrupted = true; return; }
      const idx = state.lenders.indexOf(l);
      try {
        const out = await withTimeout(Promise.resolve(fn(l, sOpts(stage))), tmo(stage), `${stage}: timed out after ${Math.round(tmo(stage) / 1000)}s`);
        const rec = out && typeof out === 'object' ? out : l;
        rec.stages = { ...(rec.stages || {}), [stamp]: new Date().toISOString() };
        if (idx >= 0) state.lenders[idx] = rec;
        stats.ran += 1;
        onLender(rec, stage);
      } catch (e) {
        stats.errors += 1;
        l.notes = [...(l.notes || []), `${stage}: ${String(e?.message || e).split('\n')[0].slice(0, 200)}`];
        // A timed-out/failed lender still counts as visited so a resume doesn't loop on it.
        l.stages = { ...(l.stages || {}), [stamp]: new Date().toISOString() };
        log(`${stage} failed for ${l.company || l.id}: ${String(e?.message || e).split('\n')[0]}`);
      }
      visited += 1;
      onProgress(stage, visited, todo.length, state);
      sinceSave += 1;
      if (sinceSave >= 5 || Date.now() - lastSave > 15000) { sinceSave = 0; lastSave = Date.now(); save(); }
    })));
    stats.ms = Date.now() - started;
    return { stats, complete: !interrupted && !shouldStop() };
  }

  // ---- stages ----
  try {
    for (const stage of PIPELINE_STAGES) {
      if (!want(stage)) continue;
      if (state.done[stage] && !forced.has(stage)) { log(`${stage}: already done, skipping`); continue; }
      if (shouldStop()) break;
      const started = Date.now();
      let result = { stats: { in: state.lenders.length, ran: 0, errors: 0, skipped: 0, ms: 0 }, complete: true };
      log(`Stage ${stage} started`);
      onProgress(stage, null, null, state);

      if (stage === 'discover') {
        if (seedLenders?.length) {
          const now = new Date().toISOString();
          // Re-enrich seeds keep their stamps (enrich.js cleared the stages to run again); other seeds start fresh.
          const seeded = seedLenders.map((s) => newLender({ ...s, stages: enrich ? { ...(s.stages || {}), discover: s.stages?.discover || now } : { discover: now } }));
          if (enrich) {
            // A resumed enrich run: the stored record replaces the old copy (it is newer), it is not merged into it.
            const ids = new Set(seeded.map((l) => l.id));
            state.lenders = [...state.lenders.filter((l) => !ids.has(l.id)), ...seeded];
          } else state.lenders = dedupe([...state.lenders, ...seeded]);
          result.stats = { in: seedLenders.length, ran: seeded.length, errors: 0, skipped: 0, ms: 0, seeded: true };
          log(enrich ? `discover: ${seeded.length} known leads to enrich again (no discovery)` : `discover: ${seeded.length} seed lenders (no discovery)`);
        } else if (!fns.discoverLenders) {
          log('discover: module not available; nothing to do');
          result.complete = false;
        } else {
          const dstats = {};
          const found = [];
          const list = await fns.discoverLenders({
            states, counties, limit, includeBlocked: true, stats: dstats, shouldStop,
            // Known lenders are skipped inside discovery, so `limit` counts new lenders only.
            excludeIds: excludeIds?.size ? excludeIds : undefined,
            log: (m) => log(m), onLender: (l) => { onLender(l, 'discover'); }, ...(stageOpts.discover || {}),
          });
          if (list && typeof list[Symbol.asyncIterator] === 'function') { for await (const l of list) found.push(l); } else found.push(...(list || []));
          const recs = found.map((l) => newLender({ ...l, stages: { ...(l.stages || {}), discover: l.stages?.discover || new Date().toISOString() } }));
          // Lenders already worked in other runs (--exclude-runs) are left out, so a new run brings new lenders.
          if (excludeIds?.size) {
            const before = recs.length;
            for (let i = recs.length - 1; i >= 0; i--) if (knownMatch(recs[i], excludeIds)) recs.splice(i, 1);
            if (before !== recs.length) log(`discover: left out ${before - recs.length} lenders already in earlier runs`);
          }
          state.lenders = dedupe([...state.lenders, ...recs]);
          state.discoverStats = dstats;
          result.stats = { in: found.length, ran: recs.length, errors: 0, skipped: 0, ms: 0, blocked: recs.filter((l) => l.blocked).length };
          result.complete = !shouldStop();
        }
        // Lenders the Grok bot found (X / web discovery): researched like directory finds; directory values win on merge.
        if (candidates?.length && !seedLenders?.length) {
          const extra = candidates.map((c) => newLender({ ...c, stages: { ...(c.stages || {}), discover: c.stages?.discover || new Date().toISOString() } }))
            .filter((l) => l.id && !knownMatch(l, excludeIds));
          const known = new Set(state.lenders.map((l) => l.id));
          state.lenders = dedupe([...state.lenders, ...extra]);
          result.stats.grokCandidates = extra.length;
          result.stats.grokCandidatesNew = extra.filter((l) => !known.has(l.id)).length;
          if (!fns.discoverLenders) result.complete = true;
          log(`discover: ${extra.length} lenders from Grok discovery added (${result.stats.grokCandidatesNew} not found by the directories)`);
        }
      }
      // Skip known: a lender can show it is one we already have only after its website or phone is found
      // (qualify). Drop those before every later stage, so no paid step (people, contacts, rescore) runs on them.
      if (stage !== 'discover' && excludeIds?.size && !baseline?.size) {
        const dup = state.lenders.map((l) => [l, knownMatch(l, excludeIds)]).filter(([, why]) => why);
        if (dup.length) {
          state.lenders = state.lenders.filter((l) => !dup.some(([d]) => d === l));
          state.knownDropped = [...(state.knownDropped || []), ...dup.map(([l, why]) => ({ id: l.id, company: l.company, domain: l.domain, why, stage }))];
          for (const [l, why] of dup) log(`${stage}: left out ${l.company || l.id}, ${why}`);
        }
      }
      // The same lender twice inside this run (two websites, one company name or phone): the first one stays.
      if (stage === 'signals' && !enrich && !seedLenders?.length) {
        const seen = new Set(); const twice = new Map();
        for (const l of state.lenders) {
          if (l.blocked) continue;
          const why = knownMatch(l, seen);
          if (why) { twice.set(l, why); continue; }
          for (const k of knownKeys([{ id: l.id, domain: l.domain, company: l.company, phone: l.phone }, ...(l.contacts?.business?.phones || []).map((p) => ({ phone: p.e164 || p.value }))])) seen.add(k);
        }
        if (twice.size) {
          state.lenders = state.lenders.filter((l) => !twice.has(l));
          state.knownDropped = [...(state.knownDropped || []), ...[...twice].map(([l, why]) => ({ id: l.id, company: l.company, domain: l.domain, why: `twice in this run: ${why}`, stage }))];
          for (const [l, why] of twice) log(`${stage}: left out ${l.company || l.id}, twice in this run (${why})`);
        }
      }
      if (stage === 'discover') {
        // handled above
      } else if (stage === 'qualify' || stage === 'signals' || stage === 'score') {
        let fn = fns[STAGE_FN[stage]];
        // The first score uses the free template sentence; Claude writes it once, at rescore (final grade).
        if (fn && stage === 'score') { const scoreFn = fn; fn = (l, o) => scoreFn(l, { ...o, whyFit: false }); }
        if (!fn) { log(`${stage}: module not available, skipped`); result.stats.skippedStage = true; } else result = await perLender(stage, fn);
      } else if (stage === 'people' || stage === 'contacts') {
        let fn = fns[STAGE_FN[stage]];
        if (fn && stage === 'people' && goodRule) {
          // Claude reads team pages only for lenders that can still be good; the others get the page rules alone.
          const search = fn;
          fn = (l, o) => search(l, canStillBeGood(l, goodRule, 'people').ok ? o : { ...o, llm: false });
        }
        // Lenders already capped to C by permanent facts (heavy marketing, unreachable site, wrong type)
        // don't need the expensive people/contact search.
        const capped = (l) => (l.score?.caps || []).some((c) => (opts.enrichAll ? HOPELESS_CAPS.test(c) : !/no decision maker|no contact/i.test(c)));
        const filter = (l) => !(opts.skipCapped !== false && capped(l));
        if (!fn) { log(`${stage}: module not available, skipped`); result.stats.skippedStage = true; } else {
          result = await perLender(stage, fn, { filter, bestFirst: Boolean(goodRule) });
          const n = state.lenders.filter((l) => !l.blocked && !filter(l)).length;
          if (n) { result.stats.cappedSkipped = n; log(`${stage}: ${n} lenders already C (marketing/site/type), not searched`); }
          if (stage === 'contacts') {
            // Research trail: say why these leads got no contact search.
            const { traceContactsSkipped } = await import('./contacts/index.js');
            for (const l of state.lenders) if (!l.blocked && !filter(l)) traceContactsSkipped(l, `not searched: lender already graded C (${(l.score?.caps || []).join('; ')})`);
          } else {
            const { trace: tr, clearTrace: ct, TOOLS: TL } = await import('./trace.js');
            for (const l of state.lenders.filter((x) => !x.blocked && !filter(x))) {
              ct(l, stage);
              for (const field of ['owner', 'owner_linkedin']) tr(l, { stage, field, layer: 'Owner search', tool: TL.rules, result: 'skipped', detail: `not searched: lender already graded C (${(l.score?.caps || []).join('; ')})` });
            }
          }
        }
        if (stage === 'contacts' && goodRule) {
          for (const l of state.lenders) if (!l.blocked && !l.paidFor) { const w = canStillBeGood(l, goodRule, 'owner_email'); l.paidFor = { ok: false, reason: w.reason || 'not searched', step: 'owner_email', points: w.points }; }
          const w = worthCounts(state.lenders) || { yes: 0, no: 0, why: {} };
          log(`paid data: ${w.yes} lenders can be good leads, ${w.no} can't and cost nothing (${Object.entries(w.why).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`).join(', ') || 'none'})`);
        }
        if (stage === 'contacts' && baseline?.size) {
          // Re-enrich: what we knew before stays unless this run proved it wrong (see enrich.js mergeEnriched).
          const { mergeEnriched } = await import('./enrich.js');
          let kept = 0;
          state.lenders = state.lenders.map((l) => {
            const old = baseline.get(l.id);
            if (!old) return l;
            const { merged } = mergeEnriched(old, l);
            kept += 1;
            return merged;
          });
          log(`contacts: merged ${kept} re-enriched leads with what we already knew (nothing known is dropped)`);
        }
      } else if (stage === 'rescore') {
        const fn = fns.scoreLender;
        if (!fn) { log('rescore: score module not available, skipped'); result.stats.skippedStage = true; } else {
          forced.add('rescore');
          // Paid data (DataForSEO) only for good leads, then the final grade + the Claude sentence (src/paid/gate.js).
          const paid = opts.paidSignals || (await import('./paidSignals.js')).addPaidSignals;
          const sentence = (l) => !goodRule || canStillBeGood(l, goodRule, 'final').ok;
          result = await perLender('rescore', async (l, o) => { const x = await paid(l, o); return fn(x, { ...o, whyFit: sentence(x) }); }, { stamp: 'rescore', bestFirst: Boolean(goodRule) });
        }
      } else if (stage === 'grok') {
        const mode = grok.mode || 'auto';
        if (mode === 'off') { log('grok: off'); result.stats.skippedStage = true; } else {
          const { startGrokStage } = await import('./grok.js');
          // Lenders already checked or waiting in an unanswered batch are not sent again (only `from: 'grok'` re-sends).
          const pending = new Set((state.grok?.batches || []).filter((b) => ['sent', 'waiting_manual'].includes(b.status)).flatMap((b) => b.refs));
          const targets = state.lenders.filter((l) => !l.blocked && ['A', 'B'].includes(l.score?.grade)
            && (from === 'grok' || (!l.stages?.grok && !pending.has(l.id))));
          result.stats.in = targets.length;
          const r = targets.length
            ? await startGrokStage(state, runDir, { lenders: targets, batchSize: grok.batchSize, mode: mode === 'auto' ? undefined : mode, env: grok.env || process.env, fetchImpl: grok.fetchImpl, log })
            : { batches: [] };
          if (!targets.length) log(pending.size ? `grok: ${pending.size} lenders still waiting for the bot's answer` : 'grok: no A/B lenders to check');
          result.stats.ran = r.batches.length;
          result.stats.batches = r.batches.map((b) => ({ runId: b.runId, status: b.status, n: b.refs.length }));
          // grok stays "not done" until every batch is answered (receive/import marks it).
          result.complete = !(state.grok?.batches || []).some((b) => ['sent', 'waiting_manual'].includes(b.status));
        }
      } else if (stage === 'rank') {
        const { rankLenders } = await import('./export.js');
        const ranked = rankLenders(state.lenders);
        result.stats = { in: state.lenders.length, ran: ranked.length, errors: 0, skipped: 0 };
      }

      result.stats.ms = result.stats.ms || Date.now() - started;
      result.stats.at = new Date().toISOString();
      state.stageStats[stage] = result.stats;
      if (result.complete && !result.stats.skippedStage) state.done[stage] = new Date().toISOString();
      forced.delete(stage);
      save();
      onStage(stage, result.stats, state);
      log(`Stage ${stage} ${result.complete ? 'done' : 'stopped'}: ${result.stats.ran} ran, ${result.stats.errors || 0} errors (${Math.round((result.stats.ms || 0) / 1000)}s)`);
      if (!result.complete && stage !== 'grok' && shouldStop()) break;
    }
    state.status = cancelled() ? 'cancelled' : outOfTime() ? 'stopped' : 'done';
    state.stopReason = cancelled() ? 'cancelled' : outOfTime() ? 'time budget reached (resume to continue)' : null;
  } catch (e) {
    state.status = 'failed';
    state.stopReason = e.message;
    log(`Pipeline failed: ${e.message}`);
    save();
    throw e;
  } finally {
    try {
      const files = writeOutputs(runDir, state);
      state.files = files;
    } catch (e) { log(`export failed: ${e.message}`); }
    save();
  }
  const spent = Object.entries(state.spend || {}).map(([p, v]) => `${p}: ${v.calls} calls${v.costUsd ? `, US$${v.costUsd.toFixed(3)}` : ''}${v.cached ? `, ${v.cached} reused` : ''}${v.skipped ? `, ${v.skipped} stopped by a limit` : ''}`).join('; ');
  if (spent) log(`Paid APIs this run: ${spent}`);
  log(`Run ${state.status}: ${state.lenders.filter((l) => !l.blocked).length} lenders kept, files in ${runDir}`);
  return state;
}

/** Merge records with the same id (domain, else company+state). */
export function dedupe(lenders) {
  const byId = new Map();
  const out = [];
  for (const l of lenders) {
    const key = l.id || `${l.company}|${l.hq?.state}`;
    if (byId.has(key)) {
      const i = byId.get(key);
      out[i] = mergeLenders(out[i], l);
    } else { byId.set(key, out.length); out.push(l); }
  }
  return out;
}
