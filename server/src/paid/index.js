// Paid APIs (Claude, DataForSEO, MillionVerifier): one place for
//   - limits per day and per month, set on the admin "Paid APIs" page (table paid_api_settings, sql/010)
//   - spend per provider per day (paid_api_usage), so limits hold across runs, restarts and deploys
//   - the cache of every answer we bought (paid_api_cache), so nothing is bought twice; it survives deploys
//   - spend per run (AsyncLocalStorage scope opened by the lender pipeline)
// Storage is the Lead Finder DB (LEADFINDER_DB_URL + LEADFINDER_DB_SECRET_KEY, PostgREST). Without it (tests, local
// runs) everything still works from memory + the disk cache; limits then count this process only.
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { cacheGet as diskGet, cacheSet as diskSet } from '../lender/people/cache.js';
import { assertNotLocalSafe, localSafe } from '../localSafe.js';

export const PROVIDERS = {
  claude: { label: 'Claude (Anthropic)', unit: 'usd', what: 'Reads unclear lender sites and team pages; writes the "why they fit" sentence.' },
  dataforseo: { label: 'DataForSEO', unit: 'usd', what: 'Google traffic, Google Ads keywords and top keywords of a lender site (2 calls, about US$0.025 a lead).' },
  millionverifier: { label: 'MillionVerifier', unit: 'checks', what: 'Checks that the owner\'s email address really exists (1 credit a check).' },
};
export const GRADE_CHOICES = [['A'], ['A', 'B']];

export const DEFAULT_SETTINGS = {
  // Sized for the daily lead schedule: about 300 lenders researched a day for 100 good ones (measured 2026-12-14:
  // US$0.025 DataForSEO per good lead, US$0.0003 Claude and 1.7 email checks per lender).
  claude: { enabled: true, dailyLimit: 1, monthlyLimit: 15, whyFitGrades: ['A', 'B'] },
  dataforseo: { enabled: true, dailyLimit: 4, monthlyLimit: 60, grades: ['A', 'B'], minPoints: 0 },
  millionverifier: { enabled: true, dailyLimit: 600, monthlyLimit: 10000, maxPerLead: 3 },
};

// Estimated cost of one call, checked against the limits before calling (the real cost is recorded after).
export const ESTIMATE = { claude: 0.003, dataforseo: 0.025, millionverifier: 1 };
// Claude Haiku 5.5 list price per token (input / output).
export const CLAUDE_PRICE = { in: 0.10 / 1e6, out: 0.50 / 1e6 };
export const claudeCost = (usage = {}) => (usage.input_tokens || 0) * CLAUDE_PRICE.in + (usage.output_tokens || 0) * CLAUDE_PRICE.out;

const DAY = 86400000;
const TZ = () => process.env.QUOTA_TIME_ZONE || 'Europe/Berlin';
export function dayOf(date = new Date(), timeZone = TZ()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
const monthOf = (day) => day.slice(0, 7);
export const sha1 = (s) => crypto.createHash('sha1').update(String(s)).digest('hex');
const round = (n, d = 4) => Math.round((Number(n) || 0) * 10 ** d) / 10 ** d;

// ---------- DB access (PostgREST) ----------

const st = {
  fetchImpl: null, // tests
  dbDownUntil: 0, dbError: null,
  settings: null, settingsAt: 0,
  usage: null, usageAt: 0, // { day, month, rows: { provider: { day: {calls,cost,skipped}, month: {...} } } }
  memCache: new Map(),
};
const dbConf = () => {
  const url = String(process.env.LEADFINDER_DB_URL || '').trim();
  const key = String(process.env.LEADFINDER_DB_SECRET_KEY || '').trim();
  return url && key ? { base: `${url.replace(/\/+$/, '').replace(/\/rest\/v1$/, '')}/rest/v1`, key } : null;
};
export const paidDbConfigured = () => Boolean(dbConf());

async function db(path, { method = 'GET', body, prefer } = {}) {
  const c = dbConf();
  if (!c || Date.now() < st.dbDownUntil) return { skipped: true };
  const headers = { apikey: c.key, Authorization: `Bearer ${c.key}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (prefer) headers.Prefer = prefer;
  try {
    const res = await (st.fetchImpl || fetch)(`${c.base}/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    const text = await res.text();
    if (!res.ok) throw new Error(/does not exist|schema cache|PGRST20[25]/i.test(text) ? 'paid API tables missing: run sql/010_paid_apis.sql' : `DB ${res.status}: ${text.slice(0, 160)}`);
    st.dbError = null;
    return { data: text ? JSON.parse(text) : null };
  } catch (e) {
    // Don't hammer a broken DB: memory + disk carry on for a minute.
    st.dbError = e.message; st.dbDownUntil = Date.now() + 60000;
    return { error: e.message };
  }
}
export const paidDbError = () => st.dbError;

// ---------- settings ----------

/** Validate settings from the page; returns { value, errors }. */
export function cleanSettings(provider, input = {}) {
  const errors = [];
  const def = DEFAULT_SETTINGS[provider];
  if (!def) return { value: null, errors: [`unknown provider ${provider}`] };
  const out = { ...def };
  const limit = (k, label) => {
    const v = input[k];
    if (v === undefined) return;
    if (v === null || v === '') { out[k] = null; return; }
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) errors.push(`${label} must be a number of 0 or more (empty = no limit).`);
    else out[k] = PROVIDERS[provider].unit === 'checks' ? Math.floor(n) : round(n, 2);
  };
  if (input.enabled !== undefined) out.enabled = Boolean(input.enabled);
  limit('dailyLimit', 'Daily limit'); limit('monthlyLimit', 'Monthly limit');
  if (out.dailyLimit != null && out.monthlyLimit != null && out.dailyLimit > out.monthlyLimit) errors.push('The daily limit can\'t be above the monthly limit.');
  const grades = (k) => {
    if (input[k] === undefined) return;
    const g = [...new Set((input[k] || []).map(String))].filter((x) => ['A', 'B'].includes(x)).sort();
    if (!g.length || !g.includes('A')) errors.push('Pick grade A, or grades A and B.');
    else out[k] = g;
  };
  if (provider === 'claude') grades('whyFitGrades');
  if (provider === 'dataforseo') {
    grades('grades');
    if (input.minPoints !== undefined) {
      const n = Number(input.minPoints);
      if (!Number.isFinite(n) || n < 0 || n > 100) errors.push('Minimum points must be from 0 to 100.'); else out.minPoints = Math.round(n);
    }
  }
  if (provider === 'millionverifier' && input.maxPerLead !== undefined) {
    const n = Number(input.maxPerLead);
    if (!Number.isInteger(n) || n < 1 || n > 6) errors.push('Checks per lead must be a whole number from 1 to 6.'); else out.maxPerLead = n;
  }
  return { value: out, errors };
}

/** Current settings per provider (DB, refreshed every 60 s; defaults fill gaps). */
export async function getPaidSettings({ fresh = false } = {}) {
  if (!fresh && st.settings && Date.now() - st.settingsAt < 60000) return st.settings;
  const out = structuredClone(DEFAULT_SETTINGS);
  const r = await db(`paid_api_settings?select=provider,settings,updated_by,updated_at&provider=in.(${Object.keys(DEFAULT_SETTINGS).join(',')})`);
  if (Array.isArray(r.data)) {
    for (const row of r.data) if (out[row.provider]) out[row.provider] = { ...out[row.provider], ...(row.settings || {}), updatedBy: row.updated_by, updatedAt: row.updated_at };
  } else if (st.settings) return st.settings; // DB hiccup: keep what we had
  st.settings = out; st.settingsAt = Date.now();
  return out;
}

export async function savePaidSettings(provider, input, by = null) {
  assertNotLocalSafe('changing paid API budgets (the live server uses these settings)');
  const { value, errors } = cleanSettings(provider, input);
  if (errors.length) { const e = new Error(errors.join(' ')); e.status = 400; throw e; }
  if (!paidDbConfigured()) { const e = new Error('No database: limits can\'t be saved (LEADFINDER_DB_URL).'); e.status = 400; throw e; }
  const r = await db('paid_api_settings?on_conflict=provider', { method: 'POST', body: { provider, settings: value, updated_by: by, updated_at: new Date().toISOString() }, prefer: 'resolution=merge-duplicates,return=minimal' });
  if (r.error) { const e = new Error(r.error); e.status = 502; throw e; }
  st.settingsAt = 0;
  return (await getPaidSettings({ fresh: true }))[provider];
}

// ---------- usage + limits ----------

const emptyUse = () => ({ calls: 0, cost: 0, skipped: 0 });
async function loadUsage(force = false) {
  const day = dayOf();
  // Without a DB the counts live in this process only, so they are never reloaded (that would reset them).
  if (!force && st.usage && st.usage.day === day && (Date.now() - st.usageAt < 60000 || !paidDbConfigured())) return st.usage;
  const month = monthOf(day);
  const rows = Object.fromEntries(Object.keys(PROVIDERS).map((p) => [p, { day: emptyUse(), month: emptyUse() }]));
  const r = await db(`paid_api_usage?select=provider,day,calls,cost_usd,skipped&day=gte.${month}-01&day=lte.${month}-31`);
  if (Array.isArray(r.data)) {
    for (const u of r.data) {
      const p = rows[u.provider]; if (!p) continue;
      for (const k of u.day === day ? ['day', 'month'] : ['month']) { p[k].calls += u.calls || 0; p[k].cost += Number(u.cost_usd) || 0; p[k].skipped += u.skipped || 0; }
    }
  } else if (st.usage && st.usage.day === day) return st.usage; // DB hiccup: keep counting in memory
  st.usage = { day, month, rows }; st.usageAt = Date.now();
  return st.usage;
}

const amount = (provider, u) => (PROVIDERS[provider].unit === 'checks' ? u.calls : u.cost);

/**
 * May we make a paid call? Checks on/off and the daily + monthly limits with this call's estimate.
 * Returns { ok, reason }. A refusal is counted as "skipped" for the page.
 */
export async function allowSpend(provider, estimate = ESTIMATE[provider]) {
  if (localSafe()) return { ok: false, reason: 'paid APIs are blocked on this local copy (LOCAL_SAFE=1)' };
  const s = (await getPaidSettings())[provider];
  if (!s) return { ok: true };
  if (!s.enabled) return refuse(provider, `${PROVIDERS[provider].label} is turned off on the Paid APIs page`);
  const over = overRunCap(provider, estimate);
  if (over) return refuse(provider, over);
  const u = (await loadUsage()).rows[provider];
  const fmt = (n) => (PROVIDERS[provider].unit === 'checks' ? `${n} checks` : `US$${Number(n).toFixed(2)}`);
  if (s.dailyLimit != null && amount(provider, u.day) + estimate > s.dailyLimit) return refuse(provider, `${PROVIDERS[provider].label} daily limit reached (${fmt(s.dailyLimit)})`);
  if (s.monthlyLimit != null && amount(provider, u.month) + estimate > s.monthlyLimit) return refuse(provider, `${PROVIDERS[provider].label} monthly limit reached (${fmt(s.monthlyLimit)})`);
  return { ok: true };
}
/** The daily schedule's own limit for this run (holder.cap = { usd, checks }), on top of the limits above. */
function overRunCap(provider, estimate) {
  const run = runScope.getStore();
  const cap = run?.cap;
  if (!cap) return null;
  const spent = run.target || {};
  if (PROVIDERS[provider].unit === 'checks') return cap.checks != null && (spent[provider]?.calls || 0) + estimate > cap.checks ? 'the daily schedule\'s limit of email checks was reached' : null;
  const usd = Object.entries(spent).filter(([p]) => PROVIDERS[p]?.unit === 'usd').reduce((t, [, v]) => t + (v.costUsd || 0), 0);
  return cap.usd != null && usd + estimate > cap.usd ? 'the daily schedule\'s paid API limit was reached' : null;
}
function refuse(provider, reason) {
  recordUse(provider, { calls: 0, costUsd: 0, skipped: 1 });
  return { ok: false, reason };
}

/** Record a paid call (calls made, real cost). Updates memory now, the DB in the background, and the run's spend. */
export function recordSpend(provider, { calls = 1, costUsd = 0 } = {}) { recordUse(provider, { calls, costUsd, skipped: 0 }); }

function recordUse(provider, { calls, costUsd, skipped }) {
  const day = dayOf();
  if (st.usage && st.usage.day === day) {
    const u = st.usage.rows[provider];
    if (u) for (const k of ['day', 'month']) { u[k].calls += calls; u[k].cost += costUsd; u[k].skipped += skipped; }
  }
  const run = runScope.getStore();
  if (run?.target) {
    const r = (run.target[provider] = run.target[provider] || { calls: 0, costUsd: 0, skipped: 0, cached: 0 });
    r.calls += calls; r.costUsd = round(r.costUsd + costUsd); r.skipped += skipped;
  }
  if (paidDbConfigured()) {
    db('rpc/lg_paid_usage_add', { method: 'POST', body: { p_provider: provider, p_day: day, p_calls: calls, p_cost: round(costUsd, 6), p_skipped: skipped } }).catch(() => {});
  }
}

function noteCached(provider) {
  const run = runScope.getStore();
  if (run?.target) {
    const r = (run.target[provider] = run.target[provider] || { calls: 0, costUsd: 0, skipped: 0, cached: 0 });
    r.cached += 1;
  }
}

/** Usage for the page: today, this month, and the last 31 days per provider. */
export async function paidUsageReport() {
  const u = await loadUsage(true);
  const since = dayOf(new Date(Date.now() - 31 * DAY));
  const r = await db(`paid_api_usage?select=provider,day,calls,cost_usd,skipped&day=gte.${since}&order=day.asc`);
  const days = Array.isArray(r.data) ? r.data.map((x) => ({ provider: x.provider, day: x.day, calls: x.calls, costUsd: round(x.cost_usd), skipped: x.skipped })) : [];
  const out = {};
  for (const p of Object.keys(PROVIDERS)) {
    const x = u.rows[p];
    out[p] = { today: { calls: x.day.calls, costUsd: round(x.day.cost), skipped: x.day.skipped }, month: { calls: x.month.calls, costUsd: round(x.month.cost), skipped: x.month.skipped }, days: days.filter((d) => d.provider === p) };
  }
  return { day: u.day, month: u.month, providers: out };
}

// ---------- cache of bought answers ----------

/**
 * A bought answer, or undefined. Order: memory, the DB, then the old disk cache (answers bought before the DB
 * cache existed). Values carry their own `at` (ISO) so callers can apply shorter ages (e.g. 'unknown' = 1 day).
 */
export async function paidCacheGet(provider, key, maxAgeDays = 30) {
  const k = `${provider}|${key}`;
  const fresh = (savedAt) => maxAgeDays == null || Date.now() - savedAt <= maxAgeDays * DAY;
  const m = st.memCache.get(k);
  if (m && fresh(m.savedAt)) { noteCached(provider.split('-')[0] === 'mv' ? 'millionverifier' : provider.split('-')[0]); return m.value; }
  const r = await db(`paid_api_cache?select=value,saved_at&provider=eq.${encodeURIComponent(provider)}&key=eq.${encodeURIComponent(key)}&limit=1`);
  const row = Array.isArray(r.data) ? r.data[0] : null;
  if (row && fresh(Date.parse(row.saved_at))) {
    remember(k, row.value, Date.parse(row.saved_at));
    noteCached(provider.split('-')[0] === 'mv' ? 'millionverifier' : provider.split('-')[0]);
    return row.value;
  }
  const disk = diskGet(`paid-${provider}`, key, maxAgeDays);
  if (disk != null) { remember(k, disk, Date.now()); noteCached(provider.split('-')[0] === 'mv' ? 'millionverifier' : provider.split('-')[0]); return disk; }
  return undefined;
}

/** Keep a bought answer (memory + disk now, DB in the background). Returns the value. */
export async function paidCacheSet(provider, key, value, costUsd = 0) {
  if (value === undefined || value === null) return value;
  remember(`${provider}|${key}`, value, Date.now());
  diskSet(`paid-${provider}`, key, value);
  await db('paid_api_cache?on_conflict=provider,key', { method: 'POST', body: { provider, key, value, cost_usd: round(costUsd, 6), saved_at: new Date().toISOString() }, prefer: 'resolution=merge-duplicates,return=minimal' });
  return value;
}

function remember(k, value, savedAt) {
  st.memCache.set(k, { value, savedAt });
  if (st.memCache.size > 5000) st.memCache.delete(st.memCache.keys().next().value);
}

// ---------- spend per run ----------

const runScope = new AsyncLocalStorage();
/** Run `fn` with a holder whose `.target` (set by the caller, e.g. state.spend) collects this run's spend. */
export function withRunSpend(holder, fn) { return runScope.run(holder, fn); }
/** True inside a run that researches every lead in full (daily schedule, "research the other leads fully"). */
export const runEnrichesAll = () => Boolean(runScope.getStore()?.enrichAll);
/** The daily schedule's good-lead rule for this run ({ grades, required, minPoints }) or null: see ./worth.js. */
export const runGoodRule = () => runScope.getStore()?.goodRule || null;

// ---------- tests ----------

export function _resetPaid({ fetchImpl = null, settings = null } = {}) {
  st.fetchImpl = fetchImpl; st.dbDownUntil = 0; st.dbError = null;
  st.settings = null; st.settingsAt = 0; st.usage = null; st.usageAt = 0; st.memCache.clear();
  if (settings) {
    const s = structuredClone(DEFAULT_SETTINGS);
    for (const [p, v] of Object.entries(settings)) s[p] = { ...s[p], ...v };
    st.settings = s; st.settingsAt = Date.now() + 365 * DAY; // pinned for the test
  }
}
