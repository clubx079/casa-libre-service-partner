// Lead Finder DB (Postgres behind a PostgREST API): every lender lead, per workspace, with the sales team's
// status and notes. Tables: lender_leads + lender_lead_runs (sql/001_lead_finder.sql, sql/002_workspaces.sql).
//
// The engine still writes its files (runs/<date>-<name>/state.json, leads.csv ...). After a run, and after every
// Grok merge, syncRun() copies the run's lenders here. A sync never sends the sales_* columns, so status and
// notes survive re-syncs. Credentials: LEADFINDER_DB_URL + LEADFINDER_DB_SECRET_KEY (server-side only).
import path from 'node:path';
import { loadState, rankLenders, dialerFields, CSV_COLUMNS, realOwnerEmail, withoutGuesses } from './export.js';
import { researchCompleteness } from './research.js';
import { LIST_COLUMNS, validStatus } from './leadView.js';

export function leadDbSettings(env = process.env) {
  const url = (env.LEADFINDER_DB_URL || '').trim().replace(/\/+$/, '').replace(/\/rest\/v1$/, '');
  const key = (env.LEADFINDER_DB_SECRET_KEY || '').trim();
  return url && key ? { url, key } : null;
}
export const leadDbConfigured = (env = process.env) => Boolean(leadDbSettings(env));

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

/** One lender → one lender_leads row (summary columns + full record + the engine's CSV row). */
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
    google_ads: adsText(l.signals?.googleAds),
    reviews: int(l.signals?.gbp?.reviews),
    rating: num(l.signals?.gbp?.rating),
    traffic_tier: l.signals?.traffic?.tier || null,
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
        await call('lender_leads?on_conflict=workspace_uuid,id', { method: 'POST', body: rows.slice(i, i + 50), prefer: 'resolution=merge-duplicates,return=minimal' });
      }
      return { lenders: rows.length };
    },

    /** Copy a run directory into the DB for one workspace. */
    async syncRun({ runDir, workspaceUuid, jobId = null }) {
      const state = loadState(runDir);
      if (!state) throw new LeadDbError(`no state.json in ${runDir}`, 404);
      return this.upsert(runToRows(state, { workspaceUuid, jobId, runName: path.basename(runDir) }));
    },

    async list(workspaceUuid) {
      const [leads, runs] = await Promise.all([
        call(`lender_leads?select=${LIST_COLUMNS.join(',')}&${ws(workspaceUuid)}&order=grade.asc.nullslast,points.desc.nullslast&limit=10000`),
        call(`lender_lead_runs?select=name,job_id,run_at,states,lenders,grade_a,grade_b,grade_c,blocked,synced_at&${ws(workspaceUuid)}&order=synced_at.desc`),
      ]);
      return { leads: leads || [], runs: runs || [] };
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
    async exportRows(workspaceUuid, ids = null) {
      const cols = 'id,company,domain,website,grade,points,owner_name,owner_title,phone,email,state,csv,sales_status,sales_note,sales_updated_at';
      if (!ids) return (await call(`lender_leads?select=${cols}&${ws(workspaceUuid)}&order=grade.asc.nullslast,points.desc.nullslast&limit=10000`)) || [];
      const out = [];
      for (let i = 0; i < ids.length; i += 150) {
        const part = ids.slice(i, i + 150).map(quoted).join(',');
        out.push(...((await call(`lender_leads?select=${cols}&${ws(workspaceUuid)}&id=in.(${q(part)})`)) || []));
      }
      const order = new Map(ids.map((id, i) => [id, i]));
      return out.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    },

    /** Lender ids already in this workspace (to skip them in a new run). */
    async knownIds(workspaceUuid) {
      const rows = await call(`lender_leads?select=id,domain&${ws(workspaceUuid)}&limit=20000`);
      return new Set((rows || []).flatMap((r) => [r.id, r.domain].filter(Boolean)));
    },

    async removeWorkspace(workspaceUuid) {
      await call(`lender_leads?${ws(workspaceUuid)}`, { method: 'DELETE', prefer: 'return=minimal' });
      await call(`lender_lead_runs?${ws(workspaceUuid)}`, { method: 'DELETE', prefer: 'return=minimal' });
    },
  };
}
