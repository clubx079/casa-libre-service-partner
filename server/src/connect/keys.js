// Connected apps: API keys that let another app (the Casa-Libre admin, later AiroLend) read and manage Lead Gen data.
// A key = consumer name + scopes (workspaces, inbox domains / emails, lead lists) + permissions. The secret is shown
// once at creation; only its SHA-256 is stored (kv row "connect:keys" in paid_api_settings, see src/kv.js).
import crypto from 'node:crypto';
import { kvGet, kvSet } from '../kv.js';
import { domainOf } from '../instantly/view.js';

export const PERMISSIONS = {
  read: 'Read everything in its scopes',
  inboxes: 'Manage inboxes and warm-up (pause / resume, warm-up on / off and settings, reply forwarding)',
  rules: 'Manage lead engine rules, the daily schedule and paid budgets (budgets only within the ceilings below)',
  campaigns: 'Manage campaigns, audiences, sending settings and the do-not-contact list',
  leads: 'Work leads: set each lead\'s sales status and note',
  send: 'Send: the master Sending switch and test sends',
};
export const PERM_KEYS = Object.keys(PERMISSIONS);
export const CONSUMERS = ['Casa-Libre admin', 'AiroLend', 'Other'];
export const PROVIDERS_FOR_CEILING = ['claude', 'dataforseo', 'millionverifier'];
const KV = 'connect:keys';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN = /^(?=.{3,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/;

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const list = (v) => (Array.isArray(v) ? v : String(v ?? '').split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean);

let memo = { at: 0, keys: null };
async function loadAll({ fresh = false } = {}) {
  if (!fresh && memo.keys && Date.now() - memo.at < 30000) return memo.keys;
  const v = await kvGet(KV, { keys: [] });
  memo = { at: Date.now(), keys: Array.isArray(v?.keys) ? v.keys : [] };
  return memo.keys;
}
async function saveAll(keys, by) { await kvSet(KV, { keys }, by); memo = { at: Date.now(), keys }; }
export const _resetKeys = () => { memo = { at: 0, keys: null }; usage.clear(); buckets.clear(); };

/**
 * Validate the form. `workspaces` = uuids this person may grant (an owner: their workspace; a super admin: any).
 * Returns { value, errors }.
 */
export function cleanKeyInput(input = {}, { workspaces = [], current = null } = {}) {
  const errors = [];
  const b = { ...(current || {}), ...input, scopes: { ...(current?.scopes || {}), ...(input.scopes || {}) } };
  const name = String(b.name || '').trim().slice(0, 80);
  if (!name) errors.push('Give the key a name.');
  const consumer = CONSUMERS.includes(b.consumer) ? b.consumer : 'Other';
  const ws = [...new Set(list(b.scopes.workspaces))];
  if (!ws.length) errors.push('Pick at least one workspace.');
  const bad = ws.filter((w) => !workspaces.includes(w));
  if (bad.length) errors.push('You can only grant access to your own workspace.');
  const domains = [...new Set(list(b.scopes.domains).map((d) => d.toLowerCase().replace(/^@/, '')))];
  const badDomains = domains.filter((d) => d !== '*' && !DOMAIN.test(d));
  if (badDomains.length) errors.push(`Not a domain: ${badDomains.join(', ')}`);
  const inboxes = [...new Set(list(b.scopes.inboxes).map((e) => e.toLowerCase()))];
  const badInboxes = inboxes.filter((e) => e !== '*' && !EMAIL.test(e));
  if (badInboxes.length) errors.push(`Not an email address: ${badInboxes.join(', ')}`);
  const lists = [...new Set(list(b.scopes.lists))].slice(0, 200);
  const p = b.permissions || {};
  const permissions = Object.fromEntries(PERM_KEYS.map((k) => [k, k === 'read' ? true : Boolean(p[k])]));
  const ceilings = {};
  for (const id of PROVIDERS_FOR_CEILING) {
    const c = b.budgetCeilings?.[id];
    if (!c) continue;
    const out = {};
    for (const k of ['dailyLimit', 'monthlyLimit']) {
      if (c[k] === '' || c[k] == null) continue;
      const n = Number(c[k]);
      if (!Number.isFinite(n) || n < 0) errors.push(`Budget ceiling ${id} ${k} must be 0 or more.`); else out[k] = n;
    }
    if (Object.keys(out).length) ceilings[id] = out;
  }
  // The daily schedule's own spend limits (US$ and email checks per day) count as budgets too.
  const sc = b.budgetCeilings?.schedule;
  if (sc) {
    const out = {};
    for (const k of ['maxSpendUsd', 'maxEmailChecks']) {
      if (sc[k] === '' || sc[k] == null) continue;
      const n = Number(sc[k]);
      if (!Number.isFinite(n) || n < 0) errors.push(`Budget ceiling schedule ${k} must be 0 or more.`); else out[k] = n;
    }
    if (Object.keys(out).length) ceilings.schedule = out;
  }
  const rate = Math.floor(Number(b.rateLimitPerMinute ?? 120));
  if (!Number.isFinite(rate) || rate < 10 || rate > 1200) errors.push('Requests per minute must be between 10 and 1,200.');
  return {
    value: { name, consumer, scopes: { workspaces: ws, domains, inboxes, lists: lists.length ? lists : ['*'] }, permissions, budgetCeilings: ceilings, rateLimitPerMinute: Number.isFinite(rate) ? rate : 120 },
    errors,
  };
}

/** What may be shown about a key (never the hash). */
export function publicKey(k) {
  if (!k) return null;
  const { hash: _h, ...rest } = k;
  return { ...rest, lastUsedAt: usage.get(k.id) || k.lastUsedAt || null, active: !k.revokedAt };
}

/** Create a key. Returns { key, token }: the token is shown once and never stored. */
export async function createKey(value, { by = null, workspaceUuid = null, now = new Date() } = {}) {
  const id = crypto.randomBytes(5).toString('hex');
  const secret = crypto.randomBytes(32).toString('base64url');
  const token = `lgk_${id}_${secret}`;
  const key = { id, ...value, prefix: `lgk_${id}`, hash: sha(secret), createdAt: now.toISOString(), createdBy: by, createdIn: workspaceUuid, revokedAt: null, revokedBy: null, lastUsedAt: null, updatedAt: now.toISOString() };
  const keys = await loadAll({ fresh: true });
  await saveAll([...keys, key], by);
  return { key: publicKey(key), token };
}

export async function listKeys(workspaceUuid = null) {
  const keys = await loadAll({ fresh: true });
  return keys.filter((k) => !workspaceUuid || k.createdIn === workspaceUuid || k.scopes?.workspaces?.includes(workspaceUuid)).map(publicKey);
}
export async function getKey(id) { return (await loadAll({ fresh: true })).find((k) => k.id === id) || null; }

export async function updateKey(id, value, { by = null, now = new Date() } = {}) {
  const keys = await loadAll({ fresh: true });
  const i = keys.findIndex((k) => k.id === id);
  if (i < 0) return null;
  keys[i] = { ...keys[i], ...value, id, hash: keys[i].hash, prefix: keys[i].prefix, updatedAt: now.toISOString(), updatedBy: by };
  await saveAll(keys, by);
  return publicKey(keys[i]);
}

export async function revokeKey(id, { by = null, now = new Date() } = {}) {
  const keys = await loadAll({ fresh: true });
  const k = keys.find((x) => x.id === id);
  if (!k) return null;
  if (!k.revokedAt) { k.revokedAt = now.toISOString(); k.revokedBy = by; await saveAll(keys, by); }
  return publicKey(k);
}

/** The key behind a bearer token, or null (unknown, wrong secret, revoked). Constant-time compare. */
export async function verifyToken(token) {
  const m = /^lgk_([0-9a-f]{10})_([A-Za-z0-9_-]{20,100})$/.exec(String(token || '').trim());
  if (!m) return null;
  const k = (await loadAll()).find((x) => x.id === m[1]);
  if (!k || k.revokedAt) return null;
  const a = Buffer.from(sha(m[2]), 'hex');
  const b = Buffer.from(String(k.hash || ''), 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return k;
}

// Last used: kept in memory, written to the DB at most once a minute per key.
const usage = new Map();
const written = new Map();
export async function touchKey(k, now = Date.now()) {
  usage.set(k.id, new Date(now).toISOString());
  if (now - (written.get(k.id) || 0) < 60000) return;
  written.set(k.id, now);
  try {
    const keys = await loadAll({ fresh: true });
    const x = keys.find((y) => y.id === k.id);
    if (x) { x.lastUsedAt = new Date(now).toISOString(); await saveAll(keys, null); }
  } catch (e) { console.warn(`connect: last-used ${k.id}: ${e.message}`); }
}

// Rate limit: requests per rolling minute per key (in memory).
const buckets = new Map();
/** Returns 0 when allowed, else the seconds to wait. */
export function rateCheck(k, now = Date.now()) {
  const limit = k.rateLimitPerMinute || 120;
  const arr = (buckets.get(k.id) || []).filter((t) => now - t < 60000);
  if (arr.length >= limit) { buckets.set(k.id, arr); return Math.max(1, Math.ceil((60000 - (now - arr[0])) / 1000)); }
  arr.push(now);
  buckets.set(k.id, arr);
  return 0;
}

// ---------- scopes (pure) ----------

export const hasPerm = (k, p) => p === 'read' || Boolean(k?.permissions?.[p]);
export const workspaceAllowed = (k, ws) => Boolean(k?.scopes?.workspaces?.includes(ws));
export function inboxAllowed(k, email) {
  const e = String(email || '').toLowerCase();
  const s = k?.scopes || {};
  return Boolean(e) && ((s.inboxes || []).some((x) => x === '*' || x === e) || (s.domains || []).some((d) => d === '*' || d === domainOf(e)));
}
export function domainAllowed(k, domain) {
  const d = String(domain || '').toLowerCase();
  const s = k?.scopes || {};
  return Boolean(d) && ((s.domains || []).some((x) => x === '*' || x === d) || (s.inboxes || []).some((e) => e === '*' || domainOf(e) === d));
}
export const listAllowed = (k, runName) => (k?.scopes?.lists || ['*']).some((x) => x === '*' || x === runName);
export const allLists = (k) => (k?.scopes?.lists || ['*']).includes('*');
