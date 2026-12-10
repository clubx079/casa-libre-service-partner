import { MongoClient } from 'mongodb';
import { config } from './config.js';

// MongoDB data layer. Collections:
//   admins      super admins of the admin portal
//   workspaces  tenants: { uuid, name, dailyQuota }
//   users       workspace logins: { workspaceUuid, email, passwordHash, role: owner|member, passwordEnc? }
//   jobs        searches, always scoped by workspaceUuid
//   leads       results, always scoped by workspaceUuid + jobId
//   usage       leads saved per workspace per day (quota): { workspaceUuid, day, leads }

let client = null;
let db = null;

export async function connect(uri = config.mongoUri) {
  if (db) return db;
  client = new MongoClient(uri, { maxPoolSize: 20 });
  await client.connect();
  db = client.db();
  await Promise.all([
    db.collection('admins').createIndex({ email: 1 }, { unique: true }),
    db.collection('workspaces').createIndex({ uuid: 1 }, { unique: true }),
    db.collection('users').createIndex({ email: 1 }, { unique: true }),
    db.collection('users').createIndex({ workspaceUuid: 1 }),
    db.collection('jobs').createIndex({ id: 1 }, { unique: true }),
    db.collection('jobs').createIndex({ workspaceUuid: 1, createdAt: -1 }),
    db.collection('leads').createIndex({ workspaceUuid: 1, jobId: 1, seq: 1 }),
    db.collection('usage').createIndex({ workspaceUuid: 1, day: 1 }, { unique: true }),
  ]);
  return db;
}

export async function disconnect() {
  await client?.close();
  client = null;
  db = null;
}

export const col = (name) => {
  if (!db) throw new Error('Database not connected');
  return db.collection(name);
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
  /** Atomically take one lead from today's quota. Returns false when the quota is used up. */
  async consume(workspaceUuid, quota) {
    const day = dayKey();
    if (!quota) { // 0 = no limit: still counted for the stats
      await col('usage').updateOne({ workspaceUuid, day }, { $inc: { leads: 1 } }, { upsert: true });
      return true;
    }
    await col('usage').updateOne({ workspaceUuid, day }, { $setOnInsert: { leads: 0 } }, { upsert: true });
    const r = await col('usage').findOneAndUpdate(
      { workspaceUuid, day, leads: { $lt: quota } },
      { $inc: { leads: 1 } },
      { returnDocument: 'after' },
    );
    return Boolean(r);
  },
};
