// Postgres storage for the app (workspaces, users, admins, searches, search leads, daily usage), used when
// MONGO_URI is not set. Talks to the Lead Finder DB's PostgREST API (LEADFINDER_DB_URL + LEADFINDER_DB_SECRET_KEY)
// and offers the small part of the MongoDB collection API the app uses, so routes don't change:
//   findOne, find().sort().limit().toArray(), insertOne, updateOne ($set / $setOnInsert, upsert),
//   findOneAndUpdate ($set), updateMany ($set), countDocuments, deleteOne, deleteMany.
// Filters: { field: value }, { field: { $in: [...] } }, { field: { $lt|$lte|$gt|$gte: n } }; null = IS NULL.
// Fields are camelCase in the app and snake_case columns in Postgres. Tables: sql/004_app_tables.sql.
// Quota (atomic): rpc lg_consume_quota.

export const PG_TABLES = {
  admins: 'app_admins',
  workspaces: 'workspaces',
  users: 'app_users',
  jobs: 'app_jobs',
  leads: 'app_search_leads',
  usage: 'app_usage',
};

const snake = (k) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const camel = (k) => k.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
const toRow = (doc) => Object.fromEntries(Object.entries(doc || {}).filter(([k, v]) => k !== '_id' && v !== undefined).map(([k, v]) => [snake(k), v]));
const fromRow = (row) => (row ? Object.fromEntries(Object.entries(row).map(([k, v]) => [camel(k), v])) : null);

const lit = (v) => {
  if (v === null) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  return `"${String(v).replace(/(["\\])/g, '\\$1')}"`;
};
const scalar = (v) => (typeof v === 'string' && /[,()"\\]/.test(v) ? lit(v) : String(v));

export function filterQuery(filter = {}) {
  const parts = [];
  for (const [k, v] of Object.entries(filter)) {
    const col = snake(k);
    if (v === null) parts.push(`${col}=is.null`);
    else if (typeof v === 'boolean') parts.push(`${col}=is.${v}`);
    else if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [op, x] of Object.entries(v)) {
        const ops = { $lt: 'lt', $lte: 'lte', $gt: 'gt', $gte: 'gte', $ne: 'neq' };
        if (op === '$in') parts.push(`${col}=in.(${x.map(lit).join(',')})`);
        else if (ops[op]) parts.push(`${col}=${ops[op]}.${scalar(x)}`);
        else throw new Error(`pgstore: unsupported operator ${op}`);
      }
    } else parts.push(`${col}=eq.${scalar(v)}`);
  }
  return parts.map((p) => { const i = p.indexOf('='); return `${p.slice(0, i)}=${encodeURIComponent(p.slice(i + 1))}`; }).join('&');
}

const orderQuery = (sort) => (sort && Object.keys(sort).length ? `order=${Object.entries(sort).map(([k, d]) => `${snake(k)}.${d < 0 ? 'desc' : 'asc'}`).join(',')}` : '');
const join = (...q) => q.filter(Boolean).join('&');

function checkUpdate(update) {
  for (const k of Object.keys(update || {})) if (!['$set', '$setOnInsert'].includes(k)) throw new Error(`pgstore: unsupported update ${k}`);
}

export function createPgStore({ url, key, fetchImpl = fetch }) {
  const base = `${String(url).replace(/\/+$/, '').replace(/\/rest\/v1$/, '')}/rest/v1`;
  async function call(path, { method = 'GET', body, prefer } = {}) {
    const headers = { apikey: key, Authorization: `Bearer ${key}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json'; // never on bodyless requests (gateway rejects them)
    if (prefer) headers.Prefer = prefer;
    const res = await fetchImpl(`${base}/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(/does not exist|schema cache|PGRST20[25]/i.test(text)
        ? `App tables missing in the Lead Finder DB: run sql/004_app_tables.sql (${text.slice(0, 120)})`
        : /duplicate key|23505/.test(text) ? `duplicate key: ${text.slice(0, 160)}` : `DB ${res.status}: ${text.slice(0, 200)}`);
      err.status = res.status;
      if (/duplicate key|23505/.test(text)) err.code = 11000; // same code as MongoDB's duplicate key error
      throw err;
    }
    return { data: text ? JSON.parse(text) : null, range: res.headers?.get?.('content-range') || null };
  }

  function collection(name) {
    const table = PG_TABLES[name];
    if (!table) throw new Error(`pgstore: unknown collection ${name}`);

    const findRows = async (filter, { sort, limit } = {}) => (await call(`${table}?${join('select=*', filterQuery(filter), orderQuery(sort), limit ? `limit=${limit}` : '')}`)).data || [];
    const patch = async (filter, set) => (await call(`${table}?${filterQuery(filter)}`, { method: 'PATCH', body: toRow(set), prefer: 'return=representation' })).data || [];

    return {
      async findOne(filter = {}) { return fromRow((await findRows(filter, { limit: 1 }))[0]); },
      find(filter = {}) {
        const q = { sort: null, limit: null };
        const cursor = {
          sort(s) { q.sort = s; return cursor; },
          limit(n) { q.limit = n; return cursor; },
          async toArray() { return (await findRows(filter, q)).map(fromRow); },
        };
        return cursor;
      },
      async insertOne(doc) {
        await call(table, { method: 'POST', body: toRow(doc), prefer: 'return=minimal' });
        return { acknowledged: true };
      },
      async updateOne(filter, update, { upsert = false } = {}) {
        checkUpdate(update);
        const set = update.$set || {};
        const rows = Object.keys(set).length ? await patch(filter, set) : await findRows(filter, { limit: 1 });
        if (rows.length || !upsert) return { matchedCount: rows.length ? 1 : 0 };
        const plain = Object.fromEntries(Object.entries(filter).filter(([, v]) => v === null || typeof v !== 'object'));
        await call(table, { method: 'POST', body: toRow({ ...plain, ...(update.$setOnInsert || {}), ...set }), prefer: 'return=minimal' });
        return { matchedCount: 0, upsertedCount: 1 };
      },
      async findOneAndUpdate(filter, update) {
        checkUpdate(update);
        const rows = await patch(filter, update.$set || {});
        return fromRow(rows[0]);
      },
      async updateMany(filter, update) {
        checkUpdate(update);
        return { modifiedCount: (await patch(filter, update.$set || {})).length };
      },
      async countDocuments(filter = {}) {
        const { range } = await call(`${table}?${join('select=*', filterQuery(filter), 'limit=1')}`, { prefer: 'count=exact' });
        const total = Number(String(range || '').split('/')[1]);
        return Number.isFinite(total) ? total : 0;
      },
      async deleteOne(filter) { await call(`${table}?${filterQuery(filter)}`, { method: 'DELETE', prefer: 'return=minimal' }); return { acknowledged: true }; },
      async deleteMany(filter) {
        if (!Object.keys(filter || {}).length) throw new Error('pgstore: deleteMany needs a filter');
        await call(`${table}?${filterQuery(filter)}`, { method: 'DELETE', prefer: 'return=minimal' });
        return { acknowledged: true };
      },
    };
  }

  return {
    collection,
    /** Atomically take one lead from today's quota (0 = no limit). */
    async consumeQuota(workspaceUuid, day, quota) {
      const { data } = await call('rpc/lg_consume_quota', { method: 'POST', body: { p_ws: workspaceUuid, p_day: day, p_quota: quota || 0 } });
      return data === true;
    },
    /** Throws a clear error when the app tables are missing. */
    async check() { for (const t of Object.values(PG_TABLES)) await call(`${t}?select=*&limit=1`); },
  };
}
