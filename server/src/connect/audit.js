// Audit log of every Connected-apps API call: key, method, path, status, time. Buffered in memory and written every
// 10 s: to table connect_audit_log (sql/011) when it exists, else to a kv row holding the newest 500 entries.
import crypto from 'node:crypto';
import { kvGet, kvSet } from '../kv.js';
import { rest, tablesReady, q, page, pageOut } from './db.js';

const KV = 'connect:audit';
const KEEP_KV = 500;
const buffer = [];
const recent = []; // newest last, for the page when nothing is written yet (and for tests)
let timer = null;

export function audit(entry) {
  const row = { id: crypto.randomUUID(), at: new Date().toISOString(), ...entry };
  buffer.push(row);
  recent.push(row);
  if (recent.length > KEEP_KV) recent.splice(0, recent.length - KEEP_KV);
  if (!timer) { timer = setTimeout(() => { timer = null; flushAudit().catch((e) => console.warn(`connect audit: ${e.message}`)); }, 10000); timer.unref?.(); }
  return row;
}

const toRow = (r) => ({ id: r.id, at: r.at, key_id: r.keyId || null, key_name: r.keyName || null, workspace_uuid: r.workspace || null, method: r.method, path: String(r.path || '').slice(0, 400), status: r.status ?? null, ms: r.ms ?? null, ip: r.ip || null, note: r.note || null });
const fromRow = (r) => ({ id: r.id, at: r.at, keyId: r.key_id, keyName: r.key_name, workspace: r.workspace_uuid, method: r.method, path: r.path, status: r.status, ms: r.ms, ip: r.ip, note: r.note });

export async function flushAudit() {
  if (!buffer.length) return 0;
  const rows = buffer.splice(0, buffer.length);
  try {
    if (await tablesReady().catch(() => false)) await rest('connect_audit_log', { method: 'POST', body: rows.map(toRow), prefer: 'return=minimal' });
    else {
      const cur = await kvGet(KV, { entries: [] });
      await kvSet(KV, { entries: [...rows, ...(cur?.entries || [])].slice(0, KEEP_KV) });
    }
  } catch (e) { buffer.unshift(...rows.slice(-1000)); throw e; }
  return rows.length;
}

/** Newest first. filter: { keyId, workspace }. */
export async function readAudit({ keyId = null, workspace = null, limit, offset } = {}) {
  const pg = page({ limit, offset }, { def: 100, max: 500 });
  const keep = (r) => (!keyId || r.keyId === keyId) && (!workspace || r.workspace === workspace);
  const pending = buffer.filter(keep).reverse();
  if (await tablesReady().catch(() => false)) {
    const f = [keyId ? `key_id=eq.${q(keyId)}` : '', workspace ? `workspace_uuid=eq.${q(workspace)}` : ''].filter(Boolean).join('&');
    const { data, total } = await rest(`connect_audit_log?select=*${f ? `&${f}` : ''}&order=at.desc&limit=${pg.limit}&offset=${pg.offset}`, { count: true });
    const entries = [...(pg.offset === 0 ? pending : []), ...(data || []).map(fromRow)];
    return { storage: 'table', entries, ...pageOut((total || 0) + pending.length, pg, entries.length) };
  }
  let stored = [];
  try { stored = (await kvGet(KV, { entries: [] }))?.entries || []; } catch { stored = []; }
  const seen = new Set(pending.map((r) => r.id));
  const all = [...pending, ...stored.filter((r) => !seen.has(r.id) && keep(r))];
  const entries = all.slice(pg.offset, pg.offset + pg.limit);
  return { storage: 'kv', entries, ...pageOut(all.length, pg, entries.length) };
}

export const _resetAudit = () => { buffer.length = 0; recent.length = 0; clearTimeout(timer); timer = null; };
export const recentAudit = () => recent.slice();
