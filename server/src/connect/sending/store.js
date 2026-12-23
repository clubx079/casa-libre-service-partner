// Campaigns, recipients and the send log (tables of sql/011_connect_and_sending.sql). Every function throws the
// needs_db_setup error while the tables are missing.
import { rates } from './tracking.js';
import crypto from 'node:crypto';
import { rest, requireTables, q, inList, page, pageOut, since, ConnectError } from '../db.js';

export const CAMPAIGN_STATUSES = ['draft', 'active', 'paused', 'finished', 'archived'];
export const LOG_STATUSES = ['sent', 'delivered', 'opened', 'clicked', 'replied', 'bounced', 'failed', 'test'];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const now = () => new Date().toISOString();
const bad = (m) => new ConnectError(m, 400, 'bad_request');

export function cleanCampaign(input = {}, current = null, { allowedInbox = () => true } = {}) {
  const errors = [];
  const b = { ...(current || {}), ...input };
  const name = String(b.name || '').trim().slice(0, 120);
  if (!name) errors.push('Give the campaign a name.');
  const inboxes = [...new Set((Array.isArray(b.inboxes) ? b.inboxes : []).map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
  const notAllowed = inboxes.filter((e) => !EMAIL.test(e) || !allowedInbox(e));
  if (notAllowed.length) errors.push(`Inboxes outside this key's scopes: ${notAllowed.join(', ')}`);
  const steps = (Array.isArray(b.steps) ? b.steps : []).slice(0, 10).map((s, i) => ({
    subject: String(s?.subject || '').trim().slice(0, 300),
    body: String(s?.body || '').slice(0, 20000),
    delayDays: i === 0 ? 0 : Math.max(0, Math.min(60, Math.floor(Number(s?.delayDays) || 0))),
    // 'casa-libre' = the Casa-Libre email design (render.js); its reply button = { word, fill }.
    ...(s?.design === 'casa-libre' ? { design: 'casa-libre', button: { word: String(s?.button?.word || '').trim().slice(0, 30), fill: String(s?.button?.fill || '').slice(0, 500) } } : {}),
  }));
  steps.forEach((s, i) => { if (!s.subject && i === 0) errors.push('Step 1 needs a subject.'); if (!s.body.trim()) errors.push(`Step ${i + 1} needs a body.`); });
  const sch = b.schedule || {};
  const startAt = sch.startAt && Number.isFinite(Date.parse(sch.startAt)) ? new Date(Date.parse(sch.startAt)).toISOString() : null;
  return { value: { name, inboxes, steps, schedule: { startAt, timezone: sch.timezone ? String(sch.timezone).slice(0, 60) : null } }, errors };
}

const out = (r, stats = null) => r && ({
  id: r.id, name: r.name, status: r.status, inboxes: r.inboxes || [], steps: r.steps || [], schedule: r.schedule || {}, audience: r.audience || {},
  stats: stats || { recipients: r.audience?.count || 0 }, createdAt: r.created_at, updatedAt: r.updated_at, createdBy: r.created_by || null,
});

async function statsFor(ids) {
  const res = new Map(ids.map((id) => [id, { recipients: 0, queued: 0, sent: 0, delivered: 0, opened: 0, clicked: 0, replied: 0, bounced: 0, failed: 0 }]));
  if (!ids.length) return res;
  const { data: recips } = await rest(`connect_recipients?select=campaign_id,status&campaign_id=${inList(ids)}&limit=100000`);
  for (const r of recips || []) { const s = res.get(r.campaign_id); if (!s) continue; s.recipients += 1; if (r.status === 'queued') s.queued += 1; }
  const { data: logs } = await rest(`connect_send_log?select=campaign_id,status,opened_at,clicked_at,replied_at,bounced_at&campaign_id=${inList(ids)}&test=is.false&limit=100000`);
  for (const l of logs || []) {
    const s = res.get(l.campaign_id); if (!s) continue;
    if (l.status === 'failed') { s.failed += 1; continue; }
    s.sent += 1;
    if (l.status !== 'bounced') s.delivered += 1;
    if (l.opened_at) s.opened += 1;
    if (l.clicked_at) s.clicked += 1;
    if (l.replied_at) s.replied += 1;
    if (l.bounced_at || l.status === 'bounced') s.bounced += 1;
  }
  for (const s of res.values()) Object.assign(s, rates(s));
  return res;
}

/** Totals over many campaigns' stats (tests are never in them), with the same rates. */
export function sumStats(list = []) {
  const keys = ['recipients', 'queued', 'sent', 'delivered', 'opened', 'clicked', 'replied', 'bounced', 'failed'];
  const t = Object.fromEntries(keys.map((k) => [k, 0]));
  for (const c of list) for (const k of keys) t[k] += Number(c?.stats?.[k] ?? c?.[k]) || 0;
  return Object.assign(t, rates(t));
}

export async function listCampaigns(ws, { updatedSince = null } = {}) {
  await requireTables();
  const f = since(updatedSince);
  const { data } = await rest(`connect_campaigns?select=*&workspace_uuid=eq.${q(ws)}${f ? `&updated_at=gt.${q(f)}` : ''}&status=neq.archived&order=updated_at.desc&limit=500`);
  const stats = await statsFor((data || []).map((r) => r.id));
  return (data || []).map((r) => out(r, stats.get(r.id)));
}

export async function getCampaign(ws, id, { withStats = true } = {}) {
  await requireTables();
  const { data } = await rest(`connect_campaigns?select=*&workspace_uuid=eq.${q(ws)}&id=eq.${q(id)}&limit=1`);
  const r = data?.[0];
  if (!r) return null;
  return out(r, withStats ? (await statsFor([r.id])).get(r.id) : null);
}

export async function createCampaign(ws, input, { by = null, allowedInbox } = {}) {
  await requireTables();
  const { value, errors } = cleanCampaign(input, null, { allowedInbox });
  if (errors.length) throw bad(errors.join(' '));
  const row = { id: crypto.randomUUID(), workspace_uuid: ws, ...value, status: 'draft', audience: { source: null, count: 0 }, created_by: by, created_at: now(), updated_at: now() };
  await rest('connect_campaigns', { method: 'POST', body: row, prefer: 'return=minimal' });
  return getCampaign(ws, row.id);
}

export async function updateCampaign(ws, id, input, { allowedInbox } = {}) {
  const cur = await getCampaign(ws, id, { withStats: false });
  if (!cur) return null;
  const { value, errors } = cleanCampaign(input, cur, { allowedInbox });
  if (errors.length) throw bad(errors.join(' '));
  const set = { ...value, updated_at: now() };
  if (input.status !== undefined) {
    if (!['draft', 'archived'].includes(input.status)) throw bad('Use start / pause to change the status; here only draft or archived.');
    set.status = input.status;
  }
  await rest(`connect_campaigns?workspace_uuid=eq.${q(ws)}&id=eq.${q(id)}`, { method: 'PATCH', body: set, prefer: 'return=minimal' });
  return getCampaign(ws, id);
}

export async function setCampaignStatus(ws, id, status) {
  const cur = await getCampaign(ws, id, { withStats: false });
  if (!cur) return null;
  if (status === 'active') {
    if (!cur.steps.length) throw bad('Add at least one step before starting.');
    if (!cur.inboxes.length) throw bad('Pick at least one sending inbox before starting.');
  }
  await rest(`connect_campaigns?workspace_uuid=eq.${q(ws)}&id=eq.${q(id)}`, { method: 'PATCH', body: { status, updated_at: now() }, prefer: 'return=minimal' });
  return getCampaign(ws, id);
}

/**
 * Add an audience. recipients: [{ email, name, company, city, source, sourceRef }]. mode append|replace.
 * Skips invalid addresses, duplicates, the do-not-contact list (isDnc) and, with oneCampaignPerPerson, people already
 * in another campaign of the workspace.
 */
export async function addAudience(ws, id, recipients, { mode = 'append', isDnc = () => false, oneCampaignPerPerson = true } = {}) {
  const cur = await getCampaign(ws, id, { withStats: false });
  if (!cur) return null;
  if (!Array.isArray(recipients)) throw bad('Send recipients as a list.');
  if (recipients.length > 5000) throw bad('At most 5,000 recipients per call.');
  if (mode === 'replace') {
    if (cur.status === 'active') throw bad('Pause the campaign before replacing its audience.');
    await rest(`connect_recipients?campaign_id=eq.${q(id)}&status=eq.queued&step=eq.0`, { method: 'DELETE', prefer: 'return=minimal' });
  }
  const skipped = { invalid: 0, duplicate: 0, dnc: 0, otherCampaign: 0 };
  const { data: existing } = await rest(`connect_recipients?select=email,campaign_id&workspace_uuid=eq.${q(ws)}&limit=200000`);
  const inThis = new Set((existing || []).filter((r) => r.campaign_id === id).map((r) => r.email));
  const inOther = new Set((existing || []).filter((r) => r.campaign_id !== id).map((r) => r.email));
  const rows = [];
  for (const r of recipients) {
    const email = String(r?.email || '').trim().toLowerCase();
    if (!EMAIL.test(email)) { skipped.invalid += 1; continue; }
    if (inThis.has(email)) { skipped.duplicate += 1; continue; }
    if (isDnc(email)) { skipped.dnc += 1; continue; }
    if (oneCampaignPerPerson && inOther.has(email)) { skipped.otherCampaign += 1; continue; }
    inThis.add(email);
    rows.push({ id: crypto.randomUUID(), campaign_id: id, workspace_uuid: ws, email, name: r.name ? String(r.name).slice(0, 120) : null, company: r.company ? String(r.company).slice(0, 160) : null, city: r.city ? String(r.city).slice(0, 80) : null, source: r.source ? String(r.source).slice(0, 80) : null, source_ref: r.sourceRef != null ? String(r.sourceRef).slice(0, 120) : null, status: 'queued', step: 0, next_at: null, created_at: now(), updated_at: now() });
  }
  for (let i = 0; i < rows.length; i += 500) await rest('connect_recipients', { method: 'POST', body: rows.slice(i, i + 500), prefer: 'return=minimal' });
  const { total } = await rest(`connect_recipients?select=id&campaign_id=eq.${q(id)}&limit=1`, { count: true });
  const source = [...new Set(recipients.map((r) => String(r?.source || '').split(':').slice(0, 2).join(':')).filter(Boolean))].join(', ') || cur.audience.source || null;
  await rest(`connect_campaigns?id=eq.${q(id)}`, { method: 'PATCH', body: { audience: { source, count: total || 0 }, updated_at: now() }, prefer: 'return=minimal' });
  return { added: rows.length, skipped, total: total || 0 };
}

const recipOut = (r) => ({ id: r.id, email: r.email, name: r.name, company: r.company, city: r.city, source: r.source, status: r.status, step: r.step, nextAt: r.next_at, lastSentAt: r.last_sent_at, inbox: r.inbox || null });
export async function listRecipients(ws, id, query = {}) {
  await requireTables();
  const pg = page(query);
  const { data, total } = await rest(`connect_recipients?select=*&workspace_uuid=eq.${q(ws)}&campaign_id=eq.${q(id)}&order=created_at.asc&limit=${pg.limit}&offset=${pg.offset}`, { count: true });
  return { ...pageOut(total, pg, (data || []).length), recipients: (data || []).map(recipOut) };
}

const logOut = (r) => ({ id: r.id, campaignId: r.campaign_id, recipient: r.recipient, inbox: r.inbox, step: r.step, subject: r.subject, status: r.status, error: r.error, sentAt: r.sent_at, openedAt: r.opened_at, clickedAt: r.clicked_at, repliedAt: r.replied_at, bouncedAt: r.bounced_at, updatedAt: r.updated_at, test: Boolean(r.test) });
export async function listSendLog(ws, query = {}, { allowedInbox = () => true } = {}) {
  await requireTables();
  const pg = page(query);
  const f = [`workspace_uuid=eq.${q(ws)}`];
  if (query.campaign) f.push(`campaign_id=eq.${q(query.campaign)}`);
  if (query.status && LOG_STATUSES.includes(query.status)) f.push(`status=eq.${q(query.status)}`);
  if (query.test === 'hide') f.push('test=is.false'); else if (query.test === 'only') f.push('test=is.true');
  if (query.opened === '1') f.push('opened_at=not.is.null');
  if (query.clicked === '1') f.push('clicked_at=not.is.null');
  const s = since(query.updated_since);
  if (s) f.push(`updated_at=gt.${q(s)}`);
  const { data, total } = await rest(`connect_send_log?select=*&${f.join('&')}&order=updated_at.desc&limit=${pg.limit}&offset=${pg.offset}`, { count: true });
  const entries = (data || []).filter((r) => allowedInbox(r.inbox)).map(logOut);
  return { ...pageOut(total, pg, (data || []).length), entries };
}

// ---------- used by the sending tick ----------

export async function activeCampaigns(ws) {
  const { data } = await rest(`connect_campaigns?select=*&workspace_uuid=eq.${q(ws)}&status=eq.active&limit=200`);
  return data || [];
}
export async function dueRecipients(campaignId, at, limit = 20) {
  const { data } = await rest(`connect_recipients?select=*&campaign_id=eq.${q(campaignId)}&status=eq.queued&or=${q(`(next_at.is.null,next_at.lte.${at})`)}&order=created_at.asc&limit=${limit}`);
  return data || [];
}
export async function updateRecipient(id, set) { await rest(`connect_recipients?id=eq.${q(id)}`, { method: 'PATCH', body: { ...set, updated_at: now() }, prefer: 'return=minimal' }); }
export async function stopPerson(ws, email, status) { await rest(`connect_recipients?workspace_uuid=eq.${q(ws)}&email=eq.${q(email)}&status=eq.queued`, { method: 'PATCH', body: { status, updated_at: now() }, prefer: 'return=minimal' }); }
export async function insertLog(row) {
  const r = { id: row.id || crypto.randomUUID(), updated_at: now(), test: false, ...row };
  await rest('connect_send_log', { method: 'POST', body: r, prefer: 'return=minimal' });
  return r;
}
export async function patchLog(id, set) { await rest(`connect_send_log?id=eq.${q(id)}`, { method: 'PATCH', body: { ...set, updated_at: now() }, prefer: 'return=minimal' }); }
export async function getLog(id) { const { data } = await rest(`connect_send_log?select=*&id=eq.${q(id)}&limit=1`); return data?.[0] || null; }
/** Per inbox: sent today, first sending day, 7-day sent / bounced. */
export async function inboxStats(ws, { today, weekAgo }) {
  const { data } = await rest(`connect_send_log?select=inbox,status,sent_at,bounced_at&workspace_uuid=eq.${q(ws)}&test=is.false&sent_at=gte.${q(weekAgo)}&limit=100000`);
  const { data: first } = await rest(`connect_send_log?select=inbox,sent_at&workspace_uuid=eq.${q(ws)}&test=is.false&status=neq.failed&order=sent_at.asc&limit=1000`);
  const out = {};
  const get = (e) => (out[e] ||= { sentToday: 0, sent7: 0, bounced7: 0, complaints7: 0, firstDay: null, lastSentAt: null });
  for (const r of data || []) {
    if (r.status === 'failed') continue;
    const s = get(r.inbox);
    s.sent7 += 1;
    if (r.bounced_at || r.status === 'bounced') s.bounced7 += 1;
    if (String(r.sent_at) >= today) s.sentToday += 1;
    if (!s.lastSentAt || r.sent_at > s.lastSentAt) s.lastSentAt = r.sent_at;
  }
  for (const r of first || []) { const s = get(r.inbox); if (!s.firstDay) s.firstDay = String(r.sent_at).slice(0, 10); }
  return out;
}
/** Logs of sent mail still waiting for a reply / bounce check (newest 500 of the last 30 days). */
export async function openLogs(ws, fromIso) {
  const { data } = await rest(`connect_send_log?select=*&workspace_uuid=eq.${q(ws)}&test=is.false&replied_at=is.null&bounced_at=is.null&status=in.(sent,delivered,opened,clicked)&sent_at=gte.${q(fromIso)}&order=sent_at.desc&limit=500`);
  return data || [];
}
export async function inOtherCampaign(ws, email, campaignId) {
  const { data } = await rest(`connect_recipients?select=campaign_id&workspace_uuid=eq.${q(ws)}&email=eq.${q(email)}&campaign_id=neq.${q(campaignId)}&limit=1`);
  return Boolean(data?.length);
}
