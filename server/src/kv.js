// Small key -> JSON store for app settings that are not worth their own table (reply forwarding rules,
// the sending connection, the forwarding log). Rows live in the Lead Finder DB table paid_api_settings
// (sql/010) under provider = "kv:<key>"; the Paid APIs code reads only its own provider names, so these rows
// are invisible there. Without a DB (tests, local dev) values stay in memory.

const mem = new Map();
let fetchImpl = null;
export const setKvFetch = (f) => { fetchImpl = f; };
export const clearKvMemory = () => mem.clear();

const conf = () => {
  const url = String(process.env.LEADFINDER_DB_URL || '').trim();
  const key = String(process.env.LEADFINDER_DB_SECRET_KEY || '').trim();
  if (!url || !key || process.env.VITEST) return null;
  return { base: `${url.replace(/\/+$/, '').replace(/\/rest\/v1$/, '')}/rest/v1`, key };
};

async function call(path, { method = 'GET', body, prefer } = {}) {
  const c = conf();
  const headers = { apikey: c.key, Authorization: `Bearer ${c.key}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (prefer) headers.Prefer = prefer;
  const res = await (fetchImpl || fetch)(`${c.base}/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`settings DB ${res.status}: ${text.slice(0, 160)}`);
  return text ? JSON.parse(text) : null;
}

const name = (key) => `kv:${key}`;

export async function kvGet(key, fallback = null) {
  if (!conf()) return mem.has(key) ? structuredClone(mem.get(key)) : fallback;
  const rows = await call(`paid_api_settings?select=settings&provider=eq.${encodeURIComponent(name(key))}`);
  return rows?.[0]?.settings ?? fallback;
}

export async function kvSet(key, value, by = null) {
  if (!conf()) { mem.set(key, structuredClone(value)); return value; }
  await call('paid_api_settings?on_conflict=provider', {
    method: 'POST', prefer: 'resolution=merge-duplicates,return=minimal',
    body: { provider: name(key), settings: value, updated_by: by, updated_at: new Date().toISOString() },
  });
  return value;
}
