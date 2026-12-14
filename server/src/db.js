import { config } from './config.js';
import { createPgStore } from './pgstore.js';

// Data layer: Postgres (the Lead Finder DB) through its PostgREST API, see src/pgstore.js and sql/004_app_tables.sql.
// Collections (tables):
//   admins      super admins of the admin portal              (app_admins)
//   workspaces  tenants: { uuid, name, dailyQuota }            (workspaces)
//   users       workspace logins: { workspaceUuid, email, passwordHash, role: owner|member, passwordEnc? } (app_users)
//   jobs        searches, always scoped by workspaceUuid        (app_jobs)
//   leads       results, always scoped by workspaceUuid + jobId (app_search_leads)
//   usage       leads saved per workspace per day (quota)       (app_usage)

let pg = null;

/** Connect to the Lead Finder DB (LEADFINDER_DB_URL + LEADFINDER_DB_SECRET_KEY). Tests pass their own url/key/fetchImpl. */
export async function connect({ url = process.env.LEADFINDER_DB_URL, key = process.env.LEADFINDER_DB_SECRET_KEY, fetchImpl } = {}) {
  if (pg) return pg;
  url = String(url || '').trim();
  key = String(key || '').trim();
  if (!url || !key) throw new Error('No database: set LEADFINDER_DB_URL and LEADFINDER_DB_SECRET_KEY');
  const store = createPgStore({ url, key, ...(fetchImpl ? { fetchImpl } : {}) });
  await store.check();
  pg = store;
  return pg;
}

export async function disconnect() {
  pg = null;
}

export const col = (name) => {
  if (!pg) throw new Error('Database not connected');
  return pg.collection(name);
};

const strip = ({ _id, ...rest } = {}) => rest;
const jobOut = (j) => j && { ...strip(j), created_at: j.createdAt, finished_at: j.finishedAt || null };

export const jobsRepo = {
  async insert(job) {
    await col('jobs').insertOne({ ...job });
  },
  async update(id, { status, stats, error, finishedAt }) {
    const set = {};
    if (status) set.status = status;
    if (stats) set.stats = stats;
    if (error) set.error = error;
    if (finishedAt) set.finishedAt = finishedAt;
    if (Object.keys(set).length) await col('jobs').updateOne({ id }, { $set: set });
  },
  async get(workspaceUuid, id) {
    return jobOut(await col('jobs').findOne({ id, workspaceUuid }));
  },
  async list(workspaceUuid) {
    return (await col('jobs').find({ workspaceUuid }).sort({ createdAt: -1 }).limit(500).toArray()).map(jobOut);
  },
  async remove(workspaceUuid, id) {
    await col('leads').deleteMany({ workspaceUuid, jobId: id });
    await col('jobs').deleteOne({ workspaceUuid, id });
  },
  // Jobs left "running" by a crash or restart can never finish.
  async markInterrupted() {
    await col('jobs').updateMany({ status: { $in: ['queued', 'running'] } }, { $set: { status: 'interrupted' } });
  },
};

let seq = Date.now();

export const leadsRepo = {
  async insert(workspaceUuid, jobId, lead) {
    const id = (seq += 1);
    await col('leads').insertOne({ workspaceUuid, jobId, seq: id, createdAt: new Date().toISOString(), data: lead });
    return id;
  },
  async byJob(workspaceUuid, jobId) {
    const rows = await col('leads').find({ workspaceUuid, jobId }).sort({ seq: 1 }).toArray();
    return rows.map((r) => ({ id: r.seq, ...r.data }));
  },
  /** One lead of a search ({ id, ...data }) or null. */
  async get(workspaceUuid, jobId, id) {
    const r = await col('leads').findOne({ workspaceUuid, jobId, seq: Number(id) });
    return r ? { id: r.seq, ...r.data } : null;
  },
  /** Replace a lead's data in place (re-enrich). The id / seq, job and created date stay. */
  async update(workspaceUuid, jobId, id, lead) {
    const { id: _drop, ...data } = lead || {};
    const r = await col('leads').updateOne({ workspaceUuid, jobId, seq: Number(id) }, { $set: { data } });
    return Boolean(r?.matchedCount);
  },
};

// ---------- daily quota (calendar day in the quota time zone) ----------

export function dayKey(date = new Date(), timeZone = config.quotaTimeZone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

export const usageRepo = {
  async today(workspaceUuid) {
    const row = await col('usage').findOne({ workspaceUuid, day: dayKey() });
    return row?.leads || 0;
  },
  /** Atomically take one lead from today's quota. Returns false when the quota is used up (0 = no limit). */
  async consume(workspaceUuid, quota) {
    return pg.consumeQuota(workspaceUuid, dayKey(), quota);
  },
};
