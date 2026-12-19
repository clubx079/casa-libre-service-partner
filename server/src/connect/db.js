// Small PostgREST helper for the Connected-apps API and the sending system (tables of sql/011_connect_and_sending.sql,
// and reads of lender_leads). Same Lead Finder DB as everything else (LEADFINDER_DB_URL + LEADFINDER_DB_SECRET_KEY).
// Tests inject their own { url, key, fetchImpl } with setConnectDb (the real env is never read under VITEST).

export const SQL_FILE = 'sql/011_connect_and_sending.sql';
export const SETUP_MESSAGE = `Needs database setup (${SQL_FILE})`;
export const CONNECT_TABLES = ['connect_campaigns', 'connect_recipients', 'connect_send_log', 'connect_audit_log'];

export class ConnectError extends Error {
  constructor(message, status = 500, code = 'error', extra = {}) { super(message); this.status = status; this.code = code; Object.assign(this, extra); }
}
export const needsSetup = () => new ConnectError(SETUP_MESSAGE, 503, 'needs_db_setup');

let injected = null;
export const setConnectDb = (c) => { injected = c; tableState.clear(); };

function conf() {
  if (injected) return injected;
  if (process.env.VITEST) return null;
  const url = String(process.env.LEADFINDER_DB_URL || '').trim();
  const key = String(process.env.LEADFINDER_DB_SECRET_KEY || '').trim();
  return url && key ? { url, key, fetchImpl: null } : null;
}
export const connectDbConfigured = () => Boolean(conf());

const missingRe = /does not exist|schema cache|PGRST20[25]|42P01/i;

/** One call. Returns { data, total }. Missing table -> needs_db_setup error. */
export async function rest(pathAndQuery, { method = 'GET', body, prefer, count = false } = {}) {
  const c = conf();
  if (!c) throw new ConnectError('Lead Finder DB is not configured (LEADFINDER_DB_URL / LEADFINDER_DB_SECRET_KEY).', 503, 'not_configured');
  const base = `${String(c.url).replace(/\/+$/, '').replace(/\/rest\/v1$/, '')}/rest/v1`;
  const headers = { apikey: c.key, Authorization: `Bearer ${c.key}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const pref = [prefer, count ? 'count=exact' : null].filter(Boolean).join(',');
  if (pref) headers.Prefer = pref;
  const res = await (c.fetchImpl || fetch)(`${base}/${pathAndQuery}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  const text = await res.text();
  if (!res.ok) {
    const table = String(pathAndQuery).split('?')[0];
    if (missingRe.test(text) && CONNECT_TABLES.includes(table)) { tableState.set(table, false); throw needsSetup(); }
    throw new ConnectError(`Lead Finder DB ${res.status}: ${text.slice(0, 200)}`, 502, 'db');
  }
  const range = res.headers?.get?.('content-range') || '';
  const total = Number(String(range).split('/')[1]);
  return { data: text ? JSON.parse(text) : null, total: Number.isFinite(total) ? total : null };
}

// Are the sql/011 tables there? Checked once a minute at most.
const tableState = new Map(); // table -> bool
let checkedAt = 0;
export async function tablesReady({ force = false } = {}) {
  if (!conf()) return false;
  if (!force && Date.now() - checkedAt < 60000 && CONNECT_TABLES.every((t) => tableState.has(t))) return CONNECT_TABLES.every((t) => tableState.get(t));
  checkedAt = Date.now();
  for (const t of CONNECT_TABLES) {
    try { await rest(`${t}?select=*&limit=1`); tableState.set(t, true); } catch (e) { if (e.code === 'needs_db_setup') tableState.set(t, false); else throw e; }
  }
  return CONNECT_TABLES.every((t) => tableState.get(t));
}
export async function requireTables() { if (!(await tablesReady())) throw needsSetup(); }

export const q = encodeURIComponent;
export const inList = (vals) => `in.(${vals.map((v) => `"${String(v).replace(/(["\\])/g, '\\$1')}"`).join(',')})`;

/** limit/offset from a query string: default 50, max 200. */
export function page(query = {}, { def = 50, max = 200 } = {}) {
  const limit = Math.max(1, Math.min(max, Math.floor(Number(query.limit) || def)));
  const offset = Math.max(0, Math.floor(Number(query.offset) || 0));
  return { limit, offset };
}
export const pageOut = (total, { limit, offset }, n) => ({ total, offset, limit, next: offset + n < (total ?? 0) ? offset + n : null });

/** A valid ISO time or null. */
export function since(v) {
  if (!v) return null;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
