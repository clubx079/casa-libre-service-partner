// Sending system settings and rules (pure parts + kv storage). Our own sender (Google Workspace SMTP through
// src/mailer); Instantly is never used to send. Everything is OFF until a workspace's master Sending switch is on.
//
// kv rows (paid_api_settings, provider "kv:<key>"):
//   connect:sending:<ws>     { master, safety, defaults, inboxes: { email: InboxSettings }, testRecipients }
//   connect:creds:<ws>       { email: { type: smtp|relay|gmail, host, port, user, passwordEnc, updatedAt } }  (Lead Gen owner only)
//   connect:gmail:<ws>       { clientEmail, clientId, projectId, keyId, privateKeyEnc, updatedAt, updatedBy }  Google service
//                            account for "gmail" inboxes (Gmail API, domain-wide delegation); owner only, key encrypted
//   connect:dnc:<ws>         { entries: [{ value, type, reason, addedAt, addedBy }] }
//   connect:forwarding:<ws>  { rules: [...], updatedAt, updatedBy }
import { kvGet, kvSet } from '../../kv.js';
import { DAYS } from '../../lender/schedule/rules.js';
import { domainOf } from '../../instantly/view.js';
import { encrypt } from '../../auth.js';
import { cleanServiceAccount, publicServiceAccount } from '../../mailer/gmail.js';

export const SAFETY_DEFAULTS = {
  maxBouncePct: 3, // pause an inbox when its bounces over the last 7 days pass this share of sent mail
  maxComplaintPct: 0.1,
  minHealth: 90, // Instantly warm-up health needed before an inbox may send
  requireDns: true, // SPF + DKIM + DMARC must pass
  stopOnReply: true,
  stopOnBounce: true,
  oneCampaignPerPerson: true, // never email the same person from two campaigns
};
export const INBOX_DEFAULTS = {
  dailyMax: 30,
  rampStart: 5, rampStep: 2, rampMax: 30, // day 1: 5, then +2 a day up to 30 (never above dailyMax)
  days: ['mon', 'tue', 'wed', 'thu', 'fri'],
  hoursFrom: '09:00', hoursTo: '17:00', timezone: 'America/New_York',
  minGapSec: 180, maxGapSec: 480,
  senderName: '', signature: '',
  trackOpens: true, trackClicks: true, // every email is tracked (owner, 2026-12-20); needs the domain's tracking address
};
export const DEFAULT_TEST_RECIPIENTS = ['omar@airosofts.com'];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const validZone = (z) => { try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return true; } catch { return false; } };

function numberIn(b, k, label, min, max, errors, whole = true) {
  if (b[k] === undefined) return undefined;
  const n = Number(b[k]);
  if (b[k] === '' || b[k] === null || !Number.isFinite(n) || n < min || n > max) { errors.push(`${label} must be between ${min} and ${max}.`); return undefined; }
  return whole ? Math.floor(n) : Math.round(n * 100) / 100;
}

export function cleanSafety(input = {}, current = SAFETY_DEFAULTS) {
  const errors = [];
  const out = { ...SAFETY_DEFAULTS, ...current };
  const set = (k, v) => { if (v !== undefined) out[k] = v; };
  set('maxBouncePct', numberIn(input, 'maxBouncePct', 'Bounce limit (%)', 0, 20, errors, false));
  set('maxComplaintPct', numberIn(input, 'maxComplaintPct', 'Complaint limit (%)', 0, 5, errors, false));
  set('minHealth', numberIn(input, 'minHealth', 'Minimum inbox health (%)', 90, 100, errors));
  for (const k of ['stopOnReply', 'stopOnBounce', 'oneCampaignPerPerson']) if (input[k] !== undefined) out[k] = Boolean(input[k]);
  // SPF + DKIM + DMARC before sending is a hard rule: it can't be switched off from outside.
  out.requireDns = true;
  return { value: out, errors };
}

export function cleanInbox(input = {}, current = INBOX_DEFAULTS) {
  const errors = [];
  const out = { ...INBOX_DEFAULTS, ...current };
  const set = (k, v) => { if (v !== undefined) out[k] = v; };
  set('dailyMax', numberIn(input, 'dailyMax', 'Daily maximum', 1, 200, errors));
  set('rampStart', numberIn(input, 'rampStart', 'Ramp-up start', 1, 200, errors));
  set('rampStep', numberIn(input, 'rampStep', 'Ramp-up step', 0, 50, errors));
  set('rampMax', numberIn(input, 'rampMax', 'Ramp-up maximum', 1, 200, errors));
  set('minGapSec', numberIn(input, 'minGapSec', 'Minimum gap (seconds)', 30, 86400, errors));
  set('maxGapSec', numberIn(input, 'maxGapSec', 'Maximum gap (seconds)', 30, 86400, errors));
  if (input.days !== undefined) {
    const d = (Array.isArray(input.days) ? input.days : String(input.days).split(',')).map((x) => String(x).trim().toLowerCase());
    out.days = DAYS.filter((x) => d.includes(x));
    if (!out.days.length) errors.push('Pick at least one sending day.');
  }
  for (const k of ['hoursFrom', 'hoursTo']) if (input[k] !== undefined) { if (HHMM.test(String(input[k]))) out[k] = String(input[k]); else errors.push('Sending hours must look like 09:00.'); }
  if (out.hoursFrom >= out.hoursTo) errors.push('Sending hours: the start must be before the end.');
  if (input.timezone !== undefined) { if (validZone(String(input.timezone))) out.timezone = String(input.timezone); else errors.push('Unknown time zone.'); }
  if (input.senderName !== undefined) out.senderName = String(input.senderName || '').trim().slice(0, 80);
  if (input.signature !== undefined) out.signature = String(input.signature || '').slice(0, 2000);
  for (const k of ['trackOpens', 'trackClicks']) if (input[k] !== undefined) out[k] = Boolean(input[k]);
  if (out.minGapSec > out.maxGapSec) errors.push('The minimum gap must not be longer than the maximum gap.');
  if (out.rampStart > out.rampMax) errors.push('Ramp-up start must not be above the ramp-up maximum.');
  return { value: out, errors };
}

// ---------- rules (pure) ----------

/** Local day + time in a zone: { day: 'YYYY-MM-DD', weekday: 'mon', hhmm: '09:30' } */
export function zonedNow(now, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' }).formatToParts(now).map((p) => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, weekday: parts.weekday.slice(0, 3).toLowerCase(), hhmm: `${parts.hour}:${parts.minute}` };
}
export function inWindow(s, now = new Date()) {
  const z = zonedNow(now, s.timezone || INBOX_DEFAULTS.timezone);
  return s.days.includes(z.weekday) && z.hhmm >= s.hoursFrom && z.hhmm < s.hoursTo;
}
/** Emails this inbox may send today: ramp-up from the first sending day, never above the daily maximum. */
export function todayLimit(s, firstSendDay = null, today = null) {
  const days = firstSendDay && today ? Math.max(0, Math.round((Date.parse(today) - Date.parse(firstSendDay)) / 864e5)) : 0;
  return Math.max(0, Math.min(s.dailyMax, s.rampMax, s.rampStart + s.rampStep * days));
}
/** A random gap between min and max, in ms. */
export const gapMs = (s, rnd = Math.random) => Math.round((s.minGapSec + rnd() * Math.max(0, s.maxGapSec - s.minGapSec)) * 1000);

/**
 * May this inbox send? Returns { connected, status, canSend, blockers }.
 * creds = its sending login (or null), account = shaped Instantly account (or null), dns = checkDomain result (or null),
 * stats = { sent7, bounced7, complaints7 }, master = workspace switch.
 */
export function eligibility({ creds = null, account = null, dns = null, safety = SAFETY_DEFAULTS, stats = {}, master = false, masterWhy = null, tracking = null }) {
  const blockers = [];
  const connected = Boolean(creds?.type) && !(creds.type === 'gmail' && !creds.clientEmail);
  if (!creds?.type) blockers.push('Not connected: no sending login for this inbox yet (it comes from the Google Workspace admin).');
  else if (!connected) blockers.push('Not connected: set to send through Gmail, but the workspace has no Google service account yet.');
  if (!master) blockers.push(masterWhy || 'Sending is switched off for this workspace (master switch).');
  const score = account?.warmup?.score;
  if (score == null) blockers.push('No warm-up health score yet.');
  else if (score < safety.minHealth) blockers.push(`Warm-up health ${score}% is below ${safety.minHealth}%.`);
  if (account && account.status?.code !== 1) blockers.push(`Inbox is ${account.status?.label || 'not active'} in Instantly.`);
  if (safety.requireDns) {
    if (!dns) blockers.push('Domain not checked yet (SPF, DKIM, DMARC).');
    else for (const k of ['spf', 'dkim', 'dmarc']) if (!dns.checks?.[k]?.ok) blockers.push(`${k.toUpperCase()} is not passing: ${dns.checks?.[k]?.note || 'missing'}.`);
  }
  // tracking = { needed, ok, host, error }: an inbox that tracks opens/clicks sends only once its domain's tracking
  // address (track.<domain>) works, so links in the mail always match the sender's domain.
  if (tracking?.needed && !tracking.ok) blockers.push(`Tracking address ${tracking.host} is not working yet: ${tracking.error || 'not checked yet'}`);
  const sent = stats.sent7 || 0;
  if (sent >= 20) {
    const b = ((stats.bounced7 || 0) / sent) * 100;
    const c = ((stats.complaints7 || 0) / sent) * 100;
    if (b > safety.maxBouncePct) blockers.push(`Paused: ${b.toFixed(1)}% bounces in 7 days (limit ${safety.maxBouncePct}%).`);
    if (c > safety.maxComplaintPct) blockers.push(`Paused: ${c.toFixed(2)}% complaints in 7 days (limit ${safety.maxComplaintPct}%).`);
  }
  return { connected, status: connected ? 'Connected' : 'Not connected', canSend: blockers.length === 0, blockers };
}

/** Is an address on the do-not-contact list (address or whole domain)? */
export function onDnc(entries = [], email) {
  const e = String(email || '').trim().toLowerCase();
  const d = domainOf(e);
  return entries.some((x) => (x.type === 'domain' ? x.value === d : x.value === e));
}

// ---------- storage ----------

const k = { sending: (ws) => `connect:sending:${ws}`, creds: (ws) => `connect:creds:${ws}`, gmail: (ws) => `connect:gmail:${ws}`, dnc: (ws) => `connect:dnc:${ws}`, fwd: (ws) => `connect:forwarding:${ws}` };

export async function getSending(ws) {
  const v = (await kvGet(k.sending(ws))) || {};
  return {
    // domains: null = the whole workspace; a list = only these sending domains are switched on.
    master: { enabled: Boolean(v.master?.enabled), domains: Array.isArray(v.master?.domains) && v.master.domains.length ? v.master.domains : null, updatedAt: v.master?.updatedAt || null, updatedBy: v.master?.updatedBy || null },
    safety: { ...SAFETY_DEFAULTS, ...(v.safety || {}), requireDns: true },
    defaults: { ...INBOX_DEFAULTS, ...(v.defaults || {}) },
    inboxes: v.inboxes || {},
    testRecipients: Array.isArray(v.testRecipients) && v.testRecipients.length ? v.testRecipients : DEFAULT_TEST_RECIPIENTS,
    updatedAt: v.updatedAt || null, updatedBy: v.updatedBy || null,
  };
}
export const inboxSettings = (s, email) => ({ ...s.defaults, ...(s.inboxes?.[String(email).toLowerCase()] || {}) });

const DOMAIN = /^([a-z0-9-]+\.)+[a-z]{2,}$/;
const domainOfEmail = (e) => String(e || '').split('@')[1]?.toLowerCase() || '';
/** A clean list of domains, or null when any entry is not a domain (or the list is empty). */
export function cleanDomains(list) {
  const out = [...new Set((Array.isArray(list) ? list : [list]).map((d) => String(d || '').trim().toLowerCase()).filter(Boolean))];
  return out.length && out.every((d) => DOMAIN.test(d)) ? out.sort() : null;
}
/** Is the Sending switch on for this inbox? (On for the whole workspace, or for the inbox's domain.) */
export function masterOn(s, inbox) {
  if (!s.master?.enabled) return false;
  return !s.master.domains || s.master.domains.includes(domainOfEmail(inbox));
}
/** Why the switch keeps this inbox from sending, or null when it does not. */
export function masterNote(s, inbox) {
  if (masterOn(s, inbox)) return null;
  if (!s.master?.enabled) return 'Sending is switched off for this workspace (master switch).';
  return `Sending is switched on only for ${s.master.domains.join(', ')}, not for ${domainOfEmail(inbox)}.`;
}

async function store(ws, s, by) {
  const { master, safety, defaults, inboxes, testRecipients } = s;
  await kvSet(k.sending(ws), { master, safety, defaults, inboxes, testRecipients, updatedAt: new Date().toISOString(), updatedBy: by }, by);
}

/** Save safety / defaults / per-inbox settings. `allowedInbox(email)` limits which inboxes may be changed. */
export async function saveSending(ws, input = {}, { by = null, allowedInbox = () => true } = {}) {
  const s = await getSending(ws);
  const errors = [];
  if (input.safety) { const r = cleanSafety(input.safety, s.safety); errors.push(...r.errors); s.safety = r.value; }
  if (input.defaults) { const r = cleanInbox(input.defaults, s.defaults); errors.push(...r.errors); s.defaults = r.value; }
  for (const [email, v] of Object.entries(input.inboxes || {})) {
    const e = email.toLowerCase();
    if (!EMAIL.test(e) || !allowedInbox(e)) { errors.push(`Not an inbox you can change: ${email}`); continue; }
    const r = cleanInbox(v || {}, inboxSettings(s, e));
    errors.push(...r.errors.map((x) => `${e}: ${x}`));
    s.inboxes[e] = r.value;
  }
  if (input.testRecipients !== undefined) {
    const list = (Array.isArray(input.testRecipients) ? input.testRecipients : [input.testRecipients]).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
    if (list.some((x) => !EMAIL.test(x))) errors.push('Test recipients must be email addresses.'); else s.testRecipients = list.slice(0, 10);
  }
  if (errors.length) { const e = new Error(errors.join(' ')); e.status = 400; e.code = 'bad_request'; throw e; }
  await store(ws, s, by);
  return getSending(ws);
}

/**
 * The Sending switch. Without `domains` it switches the whole workspace on or off (as before). With `domains`
 * (already cleaned, see cleanDomains) it switches only those sending domains on or off and leaves the others as
 * they are: e.g. on for the Casa-Libre domains while the lending inboxes stay off.
 */
export async function setMaster(ws, enabled, by = null, { domains } = {}) {
  const s = await getSending(ws);
  let next = { enabled: Boolean(enabled), domains: null };
  if (domains) {
    const cur = !s.master.enabled ? [] : s.master.domains; // null = every domain is on
    let list;
    if (enabled) list = cur === null ? null : [...new Set([...cur, ...domains])];
    else {
      const all = cur !== null ? cur : [...new Set([...Object.keys(s.inboxes || {}), ...Object.keys(await rawCreds(ws))].map(domainOfEmail).filter(Boolean))];
      list = all.filter((d) => !domains.includes(d));
    }
    next = list === null ? { enabled: true, domains: null } : list.length ? { enabled: true, domains: list.sort() } : { enabled: false, domains: null };
  }
  s.master = { ...next, updatedAt: new Date().toISOString(), updatedBy: by };
  await store(ws, s, by);
  return getSending(ws);
}

// Sending logins per inbox (set in Lead Gen by its owner; secrets encrypted, never sent out).
const rawCreds = async (ws) => (await kvGet(k.creds(ws))) || {};
/** Logins per inbox; "gmail" rows carry the workspace's service account (clientEmail, clientId, privateKeyEnc). */
export async function getCreds(ws) {
  const all = await rawCreds(ws);
  if (!Object.values(all).some((v) => v?.type === 'gmail')) return all;
  const sa = await getGmailAccount(ws);
  return Object.fromEntries(Object.entries(all).map(([e, v]) => [e, v?.type === 'gmail' && sa ? { ...v, clientEmail: sa.clientEmail, clientId: sa.clientId, privateKeyEnc: sa.privateKeyEnc } : v]));
}
export const publicCreds = (c) => Object.fromEntries(Object.entries(c || {}).map(([e, v]) => [e, v.type === 'gmail'
  ? { type: 'gmail', host: null, port: null, user: null, hasPassword: false, serviceAccount: v.clientEmail || null, updatedAt: v.updatedAt || null }
  : { type: v.type, host: v.host, port: v.port, user: v.user || null, hasPassword: Boolean(v.passwordEnc), updatedAt: v.updatedAt || null }]));

// Google service account for "gmail" inboxes (one per workspace).
export async function getGmailAccount(ws) { const v = await kvGet(k.gmail(ws)); return v?.clientEmail ? v : null; }
export async function saveGmailAccount(ws, input, by = null) {
  if (input === null) { await kvSet(k.gmail(ws), {}, by); return null; }
  const { value, errors } = cleanServiceAccount(input);
  if (errors.length) { const x = new Error(errors.join(' ')); x.status = 400; throw x; }
  const row = { ...value, updatedAt: new Date().toISOString(), updatedBy: by };
  await kvSet(k.gmail(ws), row, by);
  return publicServiceAccount(row);
}
export async function saveCreds(ws, email, input, by = null) {
  const e = String(email || '').trim().toLowerCase();
  if (!EMAIL.test(e)) { const x = new Error('Not an email address.'); x.status = 400; throw x; }
  const all = await rawCreds(ws);
  if (input === null) { delete all[e]; await kvSet(k.creds(ws), all, by); return publicCreds(await getCreds(ws)); }
  if (input.type === 'gmail') {
    if (!(await getGmailAccount(ws))) { const x = new Error('Add the Google service account first (Sending system > Send through Gmail).'); x.status = 400; throw x; }
    all[e] = { type: 'gmail', updatedAt: new Date().toISOString(), updatedBy: by };
    await kvSet(k.creds(ws), all, by);
    return publicCreds(await getCreds(ws));
  }
  const type = input.type === 'relay' ? 'relay' : 'smtp';
  const cur = all[e];
  const row = { type, host: String(input.host || (type === 'relay' ? 'smtp-relay.gmail.com' : 'smtp.gmail.com')).trim(), port: Number(input.port) || (type === 'relay' ? 587 : 465), updatedAt: new Date().toISOString(), updatedBy: by };
  if (type === 'smtp') {
    row.user = String(input.user || e).trim();
    row.passwordEnc = input.password ? encrypt(String(input.password)) : cur?.type === 'smtp' ? cur.passwordEnc : null;
    if (!row.passwordEnc) { const x = new Error('Enter the app password of this inbox.'); x.status = 400; throw x; }
  }
  all[e] = row;
  await kvSet(k.creds(ws), all, by);
  return publicCreds(await getCreds(ws));
}
/** Mailer connection object (src/mailer sendMail) for one inbox, or null. */
export function mailerConnection(c) {
  if (!c?.type) return null;
  if (c.type === 'gmail') return c.clientEmail && c.privateKeyEnc ? { type: 'gmail', clientEmail: c.clientEmail, clientId: c.clientId, privateKeyEnc: c.privateKeyEnc } : null;
  return c.type === 'relay' ? { type: 'relay', host: c.host, port: c.port } : { type: 'smtp', host: c.host, port: c.port, user: c.user, passwordEnc: c.passwordEnc };
}

// Do-not-contact list.
export async function getDnc(ws) { return (await kvGet(k.dnc(ws)))?.entries || []; }
export async function changeDnc(ws, { add = [], remove = [], reason = null } = {}, by = null) {
  const entries = await getDnc(ws);
  const norm = (v) => String(v || '').trim().toLowerCase().replace(/^@/, '');
  const rm = new Set(remove.map(norm));
  let next = entries.filter((x) => !rm.has(x.value));
  const removed = entries.length - next.length;
  const have = new Set(next.map((x) => x.value));
  let added = 0;
  for (const raw of add.slice(0, 5000)) {
    const v = norm(raw);
    if (!v || have.has(v)) continue;
    const type = EMAIL.test(v) ? 'email' : /^([a-z0-9-]+\.)+[a-z]{2,}$/.test(v) ? 'domain' : null;
    if (!type) continue;
    next.push({ value: v, type, reason: reason ? String(reason).slice(0, 200) : null, addedAt: new Date().toISOString(), addedBy: by });
    have.add(v); added += 1;
  }
  if (next.length > 50000) next = next.slice(-50000);
  await kvSet(k.dnc(ws), { entries: next }, by);
  return { total: next.length, added, removed };
}

// Reply forwarding rules ("where replies go").
export async function getForwarding(ws) {
  const v = (await kvGet(k.fwd(ws))) || {};
  return { rules: Array.isArray(v.rules) ? v.rules : [], updatedAt: v.updatedAt || null, updatedBy: v.updatedBy || null };
}
export function cleanForwardingRule(r = {}, i = 0) {
  const errors = [];
  const type = ['all', 'domain', 'inbox'].includes(r.match?.type) ? r.match.type : null;
  if (!type) errors.push(`Rule ${i + 1}: pick all inboxes, a domain or an inbox.`);
  const value = type === 'all' ? '*' : String(r.match?.value || '').trim().toLowerCase();
  if (type === 'inbox' && !EMAIL.test(value)) errors.push(`Rule ${i + 1}: not an inbox address.`);
  if (type === 'domain' && !/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(value)) errors.push(`Rule ${i + 1}: not a domain.`);
  const to = [...new Set((Array.isArray(r.to) ? r.to : String(r.to || '').split(/[\s,]+/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
  if (!to.length || to.some((x) => !EMAIL.test(x))) errors.push(`Rule ${i + 1}: forward to one or more email addresses.`);
  return { value: { id: r.id || `fw-${Date.now().toString(36)}-${i}`, match: { type, value }, to: to.slice(0, 10), active: r.active !== false, note: r.note ? String(r.note).slice(0, 200) : null }, errors };
}
/** Replace the rules a caller may see (`visible(rule)`), keep the others untouched. */
export async function saveForwarding(ws, rules = [], { by = null, visible = () => true } = {}) {
  const cur = await getForwarding(ws);
  const errors = [];
  const cleaned = (Array.isArray(rules) ? rules : []).slice(0, 100).map((r, i) => { const x = cleanForwardingRule(r, i); errors.push(...x.errors); return x.value; });
  const outOfScope = cleaned.filter((r) => !visible(r));
  if (outOfScope.length) errors.push('Some rules are about inboxes or domains outside this key\'s scopes.');
  if (errors.length) { const e = new Error(errors.join(' ')); e.status = 400; e.code = 'bad_request'; throw e; }
  const kept = cur.rules.filter((r) => !visible(r));
  await kvSet(k.fwd(ws), { rules: [...kept, ...cleaned], updatedAt: new Date().toISOString(), updatedBy: by }, by);
  return getForwarding(ws);
}
