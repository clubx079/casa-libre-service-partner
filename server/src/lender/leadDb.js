// Lead Finder DB (Postgres behind a PostgREST API): every lender lead, per workspace, with the sales team's
// status and notes. Tables: lender_leads + lender_lead_runs (sql/001_lead_finder.sql, sql/002_workspaces.sql).
//
// The engine still writes its files (runs/<date>-<name>/state.json, leads.csv ...). After a run, and after every
// Grok merge, syncRun() copies the run's lenders here. A sync never sends the sales_* columns, so status and
// notes survive re-syncs. Credentials: LEADFINDER_DB_URL + LEADFINDER_DB_SECRET_KEY (server-side only).
import path from 'node:path';
import { loadState, rankLenders, dialerFields, CSV_COLUMNS, realOwnerEmail, withoutGuesses, bestBusinessPhone, bestBusinessEmail } from './export.js';
import { researchCompleteness } from './research.js';
import { loanScale } from './loanScale.js';
import { LIST_COLUMNS, EXTRA_LIST_COLUMNS, EXTRA_COLUMN_GROUPS, validStatus } from './leadView.js';
import { mergeMissing } from './importCsv.js';
import { pickBatch, nextBatchId, availableByTimezone, BATCH_GRADES, BATCH_SIZE } from './reps.js';
import { carryGrokActivity, mergeGrokActivity } from './grokActivity.js';
import { mergeEnriched, recordEnrichment, enrichCoverage } from './enrich.js';
import { isGoodLead, NOT_GOOD, withLeadGrade } from './schedule/rules.js';

// Columns a re-enrich reads (summary columns as a fallback + the whole record: the gateway can't select inside jsonb).
const ENRICH_COLUMNS = 'id,run_name,job_id,rank,company,domain,website,grade,points,type,blocked,owner_name,owner_title,owner_confirmed,owner_email,owner_email_status,owner_phone,owner_linkedin,phone,email,city,state,lends_in,why_fit,data';

/**
 * Re-enrich sync (pure): merge each lender of an enrich run over the stored record (enrich.js mergeEnriched: nothing
 * known is lost), record the bookkeeping (data.enrichment) and keep the row's own run name, job and rank, so a lead
 * imported by hand still counts as imported. Mutates `lenders`; returns { meta: Map(id -> { run_name, job_id, rank }), added: Map(id -> []) }.
 */
export function applyEnrichSync(lenders, storedRows, { runName, now = new Date().toISOString() } = {}) {
  const byId = new Map((storedRows || []).map((r) => [r.id, r]));
  const meta = new Map(); const added = new Map();
  for (let i = 0; i < (lenders || []).length; i++) {
    const row = byId.get(lenders[i]?.id);
    if (!row) continue;
    const old = row.data && typeof row.data === 'object' && (row.data.id || row.data.company) ? row.data : null;
    const { merged, added: add } = mergeEnriched(old, lenders[i]);
    recordEnrichment(merged, { runName, added: add, now }, old?.enrichment || null);
    lenders[i] = merged;
    meta.set(merged.id, { run_name: row.run_name ?? null, job_id: row.job_id ?? null, rank: row.rank ?? null });
    added.set(merged.id, add);
  }
  return { meta, added };
}

export function leadDbSettings(env = process.env) {
  const url = (env.LEADFINDER_DB_URL || '').trim().replace(/\/+$/, '').replace(/\/rest\/v1$/, '');
  const key = (env.LEADFINDER_DB_SECRET_KEY || '').trim();
  return url && key ? { url, key } : null;
}
export const leadDbConfigured = (env = process.env) => Boolean(leadDbSettings(env));

// Later SQL files not run yet -> their columns are left out of writes and the list (newest group dropped first,
// checked once per process).
let extraGroups = EXTRA_COLUMN_GROUPS.length;
const extraCols = () => EXTRA_COLUMN_GROUPS.slice(0, extraGroups).flat();
const trimExtras = (row) => { const keep = new Set(extraCols()); const o = { ...row }; for (const k of EXTRA_LIST_COLUMNS) if (!keep.has(k)) delete o[k]; return o; };
async function withExtras(fn) {
  for (;;) {
    try { return await fn(); } catch (e) {
      if (![400, 503].includes(e.status) || extraGroups === 0) throw e;
      extraGroups -= 1;
    }
  }
}

export class LeadDbError extends Error {
  constructor(message, status = 500) { super(message); this.status = status; }
}

const int = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const day = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
const blockedText = (b) => (!b ? null : typeof b === 'string' ? b : b.reason || b.code || 'blocked');
const adsText = (a) => (a?.running === true ? 'yes' : a?.running === false ? (a.recentlyRan ? 'recently' : 'no') : null);
const q = (v) => encodeURIComponent(v);
const quoted = (v) => `"${String(v).replace(/(["\\])/g, '\\$1')}"`;

/**
 * Re-apply imported hand research (data.imports, written by scripts/lender/import-csv-leads.js) to lenders of a run
 * before they are synced, so a re-sync never drops it. Only fills what the run's record lacks. Mutates `lenders`.
 * importsById: Map(id -> [{ source, record, ... }]).
 */
export function applyImports(lenders, importsById) {
  let n = 0;
  for (const l of lenders || []) {
    const imps = importsById?.get(l.id);
    if (!imps?.length) continue;
    let cur = l;
    for (const imp of imps) if (imp?.record) cur = mergeMissing(cur, imp.record).merged;
    Object.assign(l, cur, { imports: imps, research: undefined }); // research % recomputed from the merged record
    n += 1;
  }
  return n;
}

const BATCH_TABLE_HINT = 'Rep batches need the DB update sql/005_rep_batches.sql (run it once in the SQL editor).';

/** One lender → one lender_leads row (summary columns + full record + the engine's CSV row). */
// Traffic tier and visits text: DataForSEO's Google estimate when we have it, else the free Chrome-bucket estimate.
const dfsOk = (l) => (l.signals?.dataforseo?.ok ? l.signals.dataforseo : null);
export function trafficTier(l) {
  const d = dfsOk(l);
  if (d) {
    const v = (Number(d.organicTraffic) || 0) + (Number(d.paidTraffic) || 0);
    return v >= 10000 ? 'high' : v >= 1000 ? 'medium' : v > 0 ? 'low' : 'none';
  }
  return l.signals?.traffic?.tier || null;
}
export function visitText(l) {
  const d = dfsOk(l);
  if (d) return `${((Number(d.organicTraffic) || 0) + (Number(d.paidTraffic) || 0)).toLocaleString('en-US')}`;
  const b = l.signals?.traffic?.visitBand;
  return b ? `${b} (est.)` : null;
}
/** Meta Pixel on the website (from the tag scan): 'yes' / 'no', null when the site code was not checked. */
export function metaPixelText(l) {
  const t = l.signals?.tags;
  if (!t || typeof t !== 'object') return null;
  return t.metaPixel ? 'yes' : 'no';
}

export function toLeadRow(l, { workspaceUuid = '', jobId = null, runName = null, rank = null, now = new Date().toISOString() } = {}) {
  const d = dialerFields(l);
  const csv = {};
  for (const [h, f] of CSV_COLUMNS) { const v = f(l, d); if (v != null && v !== '') csv[h] = v; }
  const ownerPhone = l.contacts?.owner?.phone;
  const ownerEmail = realOwnerEmail(l);
  const research = l.research || researchCompleteness(l);
  return {
    workspace_uuid: workspaceUuid,
    id: l.id,
    job_id: jobId,
    run_name: runName,
    company: l.company || l.domain || l.id,
    domain: l.domain || null,
    website: l.website || null,
    grade: l.score?.grade || null,
    points: int(l.score?.points),
    rank: rank ?? null,
    type: l.type || null,
    type_confidence: num(l.typeEvidence?.confidence),
    blocked: blockedText(l.blocked),
    owner_name: l.decisionMaker?.name || null,
    owner_title: l.decisionMaker?.title || null,
    owner_confirmed: l.decisionMaker ? Boolean(l.decisionMaker.confirmed) : null,
    owner_email: ownerEmail?.value || null,
    owner_email_status: ownerEmail?.status || null,
    owner_phone: ownerPhone ? ownerPhone.e164 || ownerPhone.value : null,
    owner_linkedin: l.linkedin?.owner?.url || null,
    phone: d.phone || null,
    email: d.email || null,
    city: l.hq?.city || null,
    state: l.hq?.state || null,
    lends_in: Array.isArray(l.lendsIn) ? l.lendsIn : [],
    google_ads: l.signals?.dataforseo?.runningGoogleAds ? 'yes' : adsText(l.signals?.googleAds) ?? (l.signals?.dataforseo?.ok ? 'no' : null),
    reviews: int(l.signals?.gbp?.reviews),
    rating: num(l.signals?.gbp?.rating),
    traffic_tier: trafficTier(l),
    visit_band: visitText(l),
    marketing: l.signals?.marketing?.verdict || null,
    whatsapp: l.contacts?.owner?.whatsapp?.e164 || l.contacts?.owner?.whatsapp?.value || l.contacts?.business?.whatsapp?.[0]?.e164 || l.contacts?.business?.whatsapp?.[0]?.value || null,
    business_phone: (() => { const p = bestBusinessPhone(l); return p ? p.e164 || p.value : null; })(),
    business_email: bestBusinessEmail(l)?.value || null,
    business_email_status: bestBusinessEmail(l)?.status || null,
    loan_volume_usd: loanScale(l)?.totalUsd ?? null,
    avg_loan_usd: loanScale(l)?.avgUsd ?? null,
    meta_pixel: metaPixelText(l),
    loans: int(l.activity?.loans),
    last_loan: day(l.activity?.lastLoan),
    loans_90d: int(l.activity?.last90),
    why_fit: l.score?.whyFit || null,
    research_score: int(research?.score),
    data: { ...withoutGuesses(l), research },
    csv,
    updated_at: now,
  };
}

/** A run's state → { run, rows } ready to upsert. */
export function runToRows(state, { workspaceUuid = '', jobId = null, runName } = {}) {
  const lenders = (state?.lenders || []).filter((l) => l?.id);
  const name = runName || state?.name || path.basename(state?.runDir || '') || 'run';
  const rankById = new Map(rankLenders(lenders).map((l, i) => [l.id, l.rank ?? i + 1]));
  const now = new Date().toISOString();
  const rows = lenders.map((l) => toLeadRow(l, { workspaceUuid, jobId, runName: name, rank: rankById.get(l.id) ?? null, now }));
  const g = (x) => rows.filter((r) => !r.blocked && r.grade === x).length;
  const run = {
    workspace_uuid: workspaceUuid, name, job_id: jobId, run_at: state?.createdAt || null, states: state?.opts?.states || [],
    lenders: rows.length, grade_a: g('A'), grade_b: g('B'), grade_c: g('C'), blocked: rows.filter((r) => r.blocked).length,
    report: null, synced_at: now,
  };
  return { run, rows };
}

export function leadDb({ env = process.env, fetchImpl = fetch } = {}) {
  const s = leadDbSettings(env);
  const call = async (pathAndQuery, { method = 'GET', body, prefer } = {}) => {
    if (!s) throw new LeadDbError('Lead Finder DB is not configured (LEADFINDER_DB_URL / LEADFINDER_DB_SECRET_KEY).', 503);
    const res = await fetchImpl(`${s.url}/rest/v1/${pathAndQuery}`, {
      method,
      // No Content-Type without a body: the AiroBase gateway rejects an empty JSON body (FST_ERR_CTP_EMPTY_JSON_BODY).
      headers: { apikey: s.key, Authorization: `Bearer ${s.key}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(prefer ? { Prefer: prefer } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      if (/does not exist|schema cache|PGRST205|42703/i.test(text)) throw new LeadDbError('Lead Finder DB tables are missing or out of date: run sql/001_lead_finder.sql and sql/002_workspaces.sql.', 503);
      throw new LeadDbError(`Lead Finder DB ${res.status}: ${text.slice(0, 200)}`, 502);
    }
    return text ? JSON.parse(text) : null;
  };
  const ws = (uuid) => `workspace_uuid=eq.${q(uuid)}`;

  return {
    configured: Boolean(s),

    /** Upsert a run (one row) and its lenders (batches of 50). */
    async upsert({ run, rows }) {
      await call('lender_lead_runs?on_conflict=workspace_uuid,name', { method: 'POST', body: [run], prefer: 'resolution=merge-duplicates,return=minimal' });
      for (let i = 0; i < rows.length; i += 50) {
        const part = rows.slice(i, i + 50);
        const send = (body) => call('lender_leads?on_conflict=workspace_uuid,id', { method: 'POST', body, prefer: 'resolution=merge-duplicates,return=minimal' });
        // Columns of SQL files not run yet are left out instead of failing the sync.
        await withExtras(() => send(part.map(trimExtras)));
      }
      return { lenders: rows.length };
    },

    /** Copy a run directory into the DB for one workspace (imported hand research on those leads is kept). */
    async syncRun({ runDir, workspaceUuid, jobId = null, goodOnly = null }) {
      let state = loadState(runDir);
      if (!state) throw new LeadDbError(`no state.json in ${runDir}`, 404);
      await this.keepImports(workspaceUuid, state.lenders || []);
      const runName = path.basename(runDir);
      // Re-enrich runs: merged over what the DB already holds for these leads (never erases), bookkeeping recorded.
      let meta = null;
      if (state.opts?.enrich) {
        const stored = await this.rowsWithData(workspaceUuid, (state.lenders || []).map((l) => l?.id).filter(Boolean));
        state = { ...state, lenders: [...(state.lenders || [])] };
        ({ meta } = applyEnrichSync(state.lenders, stored, { runName }));
      }
      const out = runToRows(state, { workspaceUuid, jobId, runName });
      if (meta) for (const r of out.rows) { const m = meta.get(r.id); if (m) Object.assign(r, { run_name: m.run_name || r.run_name, job_id: m.job_id ?? r.job_id, rank: m.rank ?? r.rank }); }
      // Daily schedule on "good leads only": the others stay out of the list, kept only so they are never researched again.
      if (goodOnly) for (const r of out.rows) if (!r.blocked && !isGoodLead(r, goodOnly)) r.blocked = NOT_GOOD;
      // Grok discovery activity is written to the DB rows only: keep it when the run is synced again.
      try { await this.keepGrokActivity(workspaceUuid, out.rows); } catch { /* best effort; the sync itself matters more */ }
      return this.upsert(out);
    },

    /** Copy data.grokActivity of the stored rows into rows about to be upserted (mutates rows). */
    async keepGrokActivity(workspaceUuid, rows) {
      const ids = rows.map((r) => r.id).filter(Boolean);
      for (let i = 0; i < ids.length; i += 150) {
        const part = ids.slice(i, i + 150).map(quoted).join(',');
        // The DB gateway can't select inside jsonb (data->grokActivity returns 400), so records are read whole.
        const stored = (await call(`lender_leads?select=id,data&${ws(workspaceUuid)}&id=in.(${q(part)})`)) || [];
        const byId = new Map(stored.map((r) => [r.id, r.data?.grokActivity]).filter(([, a]) => Array.isArray(a) && a.length));
        for (const row of rows) if (byId.has(row.id)) carryGrokActivity(row.data, byId.get(row.id));
      }
    },

    /** Known lenders of a workspace for matching Grok discovery items (domain, phones, name + state). */
    async knownLenders(workspaceUuid) {
      return (await call(`lender_leads?select=id,company,domain,website,city,state,phone,owner_phone&${ws(workspaceUuid)}&limit=20000`)) || [];
    },

    /** Add dated Grok activity evidence to one stored lead (never changes any other value). */
    async addGrokActivity(workspaceUuid, id, entries = [], now = new Date().toISOString()) {
      const rows = await call(`lender_leads?select=id,data&${ws(workspaceUuid)}&id=eq.${q(id)}&limit=1`);
      const row = rows?.[0];
      if (!row) return { found: false, added: 0 };
      const data = row.data && typeof row.data === 'object' ? row.data : {};
      const added = mergeGrokActivity(data, entries);
      if (added) await call(`lender_leads?${ws(workspaceUuid)}&id=eq.${q(id)}`, { method: 'PATCH', body: { data, updated_at: now }, prefer: 'return=minimal' });
      return { found: true, added };
    },

    /** Merge the stored imports (data.imports) of these lenders back into them before an upsert. Returns how many. */
    async keepImports(workspaceUuid, lenders) {
      const ids = (lenders || []).map((l) => l?.id).filter(Boolean);
      const byId = new Map();
      for (let i = 0; i < ids.length; i += 150) {
        const part = ids.slice(i, i + 150).map(quoted).join(',');
        // The DB gateway can't select inside jsonb (data->imports), so the records are read whole.
        const rows = (await call(`lender_leads?select=id,data&${ws(workspaceUuid)}&id=in.(${q(part)})`)) || [];
        for (const r of rows) { const imps = r.data?.imports; if (Array.isArray(imps) && imps.length) byId.set(r.id, imps); }
      }
      return applyImports(lenders, byId);
    },

    /** The leads one job saved, with their whole record (daily schedule: counting good leads). */
    async jobRows(workspaceUuid, jobId) {
      const out = [];
      for (let off = 0; ; off += 100) {
        const rows = (await call(`lender_leads?select=*&${ws(workspaceUuid)}&job_id=eq.${q(jobId)}&order=id.asc&limit=100&offset=${off}`)) || [];
        out.push(...rows);
        if (rows.length < 100) break;
      }
      return out;
    },

    /** Light rows for de-duplication: ids, domains, phones (summary columns + the csv row's phone lists), grade, blocked. */
    async matchRows(workspaceUuid) {
      const out = [];
      for (let off = 0; ; off += 1000) {
        const rows = (await call(`lender_leads?select=id,company,domain,website,phone,owner_phone,grade,points,blocked,run_name,csv&${ws(workspaceUuid)}&order=id.asc&limit=1000&offset=${off}`)) || [];
        out.push(...rows);
        if (rows.length < 1000) break;
      }
      return out;
    },

    /** Full rows (all columns) for these ids, in the given order. */
    async getMany(workspaceUuid, ids) {
      const out = [];
      for (let i = 0; i < ids.length; i += 100) {
        const part = ids.slice(i, i + 100).map(quoted).join(',');
        out.push(...((await call(`lender_leads?select=*&${ws(workspaceUuid)}&id=in.(${q(part)})`)) || []));
      }
      const order = new Map(ids.map((id, i) => [id, i]));
      return out.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    },

    // ---------- rep batches (sql/005): lender_leads.rep_batch + lender_rep_batches ----------

    async batchTable(fn) {
      try { return await fn(); } catch (e) {
        if (e instanceof LeadDbError && e.status === 503) throw new LeadDbError(BATCH_TABLE_HINT, 503);
        throw e;
      }
    },

    /** The workspace's batches (newest first) + unbatched callable leads per time zone. */
    async listBatches(workspaceUuid, { grades = BATCH_GRADES.AB } = {}) {
      return this.batchTable(async () => {
        const [batches, open] = await Promise.all([
          call(`lender_rep_batches?select=*&${ws(workspaceUuid)}&order=created_at.desc&limit=500`),
          this.batchCandidates(workspaceUuid),
        ]);
        return { batches: batches || [], available: availableByTimezone(open, grades) };
      });
    },

    async batchCandidates(workspaceUuid, schedule = null) {
      const cols = 'id,company,grade,points,city,state,phone,owner_phone,owner_name,blocked,sales_status,rep_batch';
      if (schedule) {
        // Good leads (section A) go into batches first; `grade` stays the fit level here.
        const all = (extra) => call(`lender_leads?select=${[...new Set([...cols.split(','), ...LIST_COLUMNS, ...extra, 'csv'])].join(',')}&${ws(workspaceUuid)}&rep_batch=is.null&limit=20000`);
        const rows = (await withExtras(() => all(extraCols()))) || [];
        const sections = withLeadGrade(rows, schedule);
        return rows.map(({ csv: _c, ...r }, i) => ({ ...r, section: sections[i].grade }));
      }
      return (await call(`lender_leads?select=${cols}&${ws(workspaceUuid)}&rep_batch=is.null&limit=20000`)) || [];
    },

    /**
     * Make the next batch: best unbatched leads of one time zone. Each lead is claimed with a conditional update
     * (rep_batch is null), so a lead never lands in two batches even when two people click at once.
     */
    async createBatch(workspaceUuid, { timezone = null, size = BATCH_SIZE, grades = BATCH_GRADES.AB, by = null, schedule = null, now = new Date() } = {}) {
      return this.batchTable(async () => {
        const pick = pickBatch(await this.batchCandidates(workspaceUuid, schedule), { timezone, size, grades });
        if (!pick) throw new LeadDbError(timezone ? `No unbatched leads with a phone left in ${timezone} time.` : 'No unbatched leads with a phone left.', 400);
        const existing = (await call(`lender_rep_batches?select=id&${ws(workspaceUuid)}`)) || [];
        const id = nextBatchId(existing, now);
        const batch = { workspace_uuid: workspaceUuid, id, timezone: pick.timezone, lead_ids: pick.ids, created_by: by, created_at: now.toISOString() };
        await call('lender_rep_batches', { method: 'POST', body: [batch], prefer: 'return=minimal' });
        const part = pick.ids.map(quoted).join(',');
        const claimed = (await call(`lender_leads?${ws(workspaceUuid)}&id=in.(${q(part)})&rep_batch=is.null&select=id`, {
          method: 'PATCH', body: { rep_batch: id, rep_batched_at: now.toISOString() }, prefer: 'return=representation',
        })) || [];
        const got = new Set(claimed.map((r) => r.id));
        const leadIds = pick.ids.filter((x) => got.has(x));
        if (leadIds.length !== pick.ids.length) {
          await call(`lender_rep_batches?${ws(workspaceUuid)}&id=eq.${q(id)}`, { method: 'PATCH', body: { lead_ids: leadIds }, prefer: 'return=minimal' });
        }
        return { ...batch, lead_ids: leadIds };
      });
    },

    async getBatch(workspaceUuid, id) {
      return this.batchTable(async () => (await call(`lender_rep_batches?select=*&${ws(workspaceUuid)}&id=eq.${q(id)}&limit=1`))?.[0] || null);
    },

    /** Every lead (list columns) + the runs. With the workspace's schedule, `grade` is the section: A good / B other. */
    async list(workspaceUuid, { schedule = null } = {}) {
      const [leads, runs] = await Promise.all([
        (async () => {
          const q2 = (cols) => call(`lender_leads?select=${cols.join(',')}&${ws(workspaceUuid)}&order=grade.asc.nullslast,points.desc.nullslast&limit=10000`);
          return withExtras(() => q2([...LIST_COLUMNS, ...extraCols(), ...(schedule?.required?.includes('loan_types') ? ['csv'] : [])]));
        })(),
        call(`lender_lead_runs?select=name,job_id,run_at,states,lenders,grade_a,grade_b,grade_c,blocked,synced_at&${ws(workspaceUuid)}&order=synced_at.desc`),
      ]);
      return { leads: schedule ? withLeadGrade(leads, schedule).map(({ csv: _c, ...l }) => l) : leads || [], runs: runs || [] };
    },

    async get(workspaceUuid, id) {
      const rows = await call(`lender_leads?select=*&${ws(workspaceUuid)}&id=eq.${q(id)}&limit=1`);
      return rows?.[0] || null;
    },

    async saveSales(workspaceUuid, id, { status, note } = {}, by = null) {
      const patch = { sales_updated_at: new Date().toISOString(), sales_updated_by: by };
      if (status !== undefined) {
        if (!validStatus(status)) throw new LeadDbError('Unknown sales status', 400);
        patch.sales_status = status;
      }
      if (note !== undefined) patch.sales_note = note == null ? null : String(note).slice(0, 4000);
      const rows = await call(`lender_leads?${ws(workspaceUuid)}&id=eq.${q(id)}&select=id,sales_status,sales_note,sales_updated_at,sales_updated_by`, { method: 'PATCH', body: patch, prefer: 'return=representation' });
      if (!rows?.length) throw new LeadDbError('Lead not found', 404);
      return rows[0];
    },

    /** Rows for the CSV export (csv + sales columns). ids = null → every lead of the workspace. */
    async exportRows(workspaceUuid, ids = null) { return withExtras(() => this.exportRowsNow(workspaceUuid, ids)); },
    async exportRowsNow(workspaceUuid, ids) {
      const cols = 'id,company,domain,website,grade,points,blocked,owner_name,owner_title,owner_email,owner_phone,owner_linkedin,phone,email,state,csv,google_ads,reviews,traffic_tier,sales_status,sales_note,sales_updated_at' + extraCols().map((c) => `,${c}`).join('');
      if (!ids) return (await call(`lender_leads?select=${cols}&${ws(workspaceUuid)}&order=grade.asc.nullslast,points.desc.nullslast&limit=10000`)) || [];
      const out = [];
      for (let i = 0; i < ids.length; i += 150) {
        const part = ids.slice(i, i + 150).map(quoted).join(',');
        out.push(...((await call(`lender_leads?select=${cols}&${ws(workspaceUuid)}&id=in.(${q(part)})`)) || []));
      }
      const order = new Map(ids.map((id, i) => [id, i]));
      return out.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    },

    /** Stored rows (summary columns + data) for these ids. */
    async rowsWithData(workspaceUuid, ids) {
      const out = [];
      for (let i = 0; i < ids.length; i += 100) {
        const part = ids.slice(i, i + 100).map(quoted).join(',');
        out.push(...((await call(`lender_leads?select=${ENRICH_COLUMNS}&${ws(workspaceUuid)}&id=in.(${q(part)})`)) || []));
      }
      return out;
    },

    /** Not-blocked leads of a workspace with their whole record (re-enrich candidates, coverage). */
    async enrichRows(workspaceUuid) {
      const out = [];
      for (let off = 0; ; off += 200) {
        const rows = (await call(`lender_leads?select=${ENRICH_COLUMNS}&${ws(workspaceUuid)}&blocked=is.null&order=id.asc&limit=200&offset=${off}`)) || [];
        out.push(...rows);
        if (rows.length < 200) break;
      }
      return out;
    },

    /** Owner-contact coverage of the workspace (read only). */
    async coverage(workspaceUuid) {
      return enrichCoverage(await this.enrichRows(workspaceUuid));
    },

    /** Lender ids already in this workspace (to skip them in a new run). */
    async knownIds(workspaceUuid) {
      // ids, domains, company names and phones (lender/known.js): a lender found again under another
      // website or without one is still skipped.
      const rows = await call(`lender_leads?select=id,domain,company,phone,business_phone&${ws(workspaceUuid)}&limit=20000`);
      const { knownKeys } = await import('./known.js');
      return knownKeys(rows || []);
    },

    async removeWorkspace(workspaceUuid) {
      await call(`lender_leads?${ws(workspaceUuid)}`, { method: 'DELETE', prefer: 'return=minimal' });
      await call(`lender_lead_runs?${ws(workspaceUuid)}`, { method: 'DELETE', prefer: 'return=minimal' });
    },
  };
}
