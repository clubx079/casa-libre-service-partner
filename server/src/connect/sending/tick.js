// The sender: a tick every minute. It does NOTHING for a workspace whose master Sending switch is off (the default),
// and nothing at all on a LOCAL_SAFE copy. When on, for each active campaign it sends the due steps through the
// inbox's own Google Workspace login (src/mailer), one email per inbox per gap, respecting every rule:
//   inbox connected + health >= minimum + SPF/DKIM/DMARC passing + not paused for bounces/complaints,
//   sending days/hours in the inbox's time zone, today's ramp-up limit, min/max gap between emails,
//   do-not-contact list, one campaign per person, stop on reply / bounce.
// Replies and bounces are found in the inbox's received mail (Instantly read API) and stop the person's sequence.
import { localSafe } from '../../localSafe.js';
import { tablesReady } from '../db.js';
import { emit } from '../bus.js';
import { getSending, inboxSettings, getCreds, mailerConnection, getDnc, onDnc, eligibility, inWindow, todayLimit, gapMs, zonedNow, getForwarding, masterOn } from './settings.js';
import { renderEmail } from './render.js';
import { verifyTracking, getTracking, trackingBase, wantsTracking, trackingHostFor, domainOfInbox } from './tracking.js';
import * as store from './store.js';
import { checkDomain } from '../dns.js';

const st = { timer: null, lastTick: null, lastError: null, nextAt: new Map() }; // nextAt: inbox -> ms when it may send again
export const tickState = () => ({ on: Boolean(st.timer), lastTick: st.lastTick, lastError: st.lastError, localSafe: localSafe() });

async function realDeps() {
  const [{ col }, inst, mailer] = await Promise.all([import('../../db.js'), import('../../instantly/routes.js'), import('../../mailer/index.js')]);
  return {
    workspaces: async () => (await col('workspaces').find({}).toArray()).map((w) => w.uuid),
    accounts: async (ws) => { const c = inst.instantlyFor(ws); return c.configured ? (await inst.instantlyAccounts(c)).accounts : []; },
    received: async (ws, inbox) => { const c = inst.instantlyFor(ws); if (!c.configured) return []; return (await c.api.emails({ eaccount: inbox, email_type: 'received', limit: '50' }))?.items || []; },
    send: (conn, msg) => mailer.sendMail(conn, msg),
    dns: (domain) => checkDomain(domain),
    now: () => new Date(),
    // Tracking addresses (track.<domain>) of these domains; failing ones are re-checked every 10 minutes.
    tracking: (ws, domains) => verifyTracking(ws, domains),
  };
}

const lower = (s) => String(s || '').trim().toLowerCase();
const fromAddress = (e) => lower(e.from_address_email || (typeof e.from_address === 'string' ? e.from_address : '') || e.from || '');
const BOUNCE_FROM = /mailer-daemon|postmaster/i;

/** Mark replies and bounces from the inboxes' received mail; stop those people's sequences. */
async function checkReplies(ws, s, deps, nowIso) {
  const open = await store.openLogs(ws, new Date(Date.parse(nowIso) - 30 * 864e5).toISOString());
  const byInbox = new Map();
  for (const l of open) { if (!byInbox.has(l.inbox)) byInbox.set(l.inbox, []); byInbox.get(l.inbox).push(l); }
  for (const [inbox, logs] of byInbox) {
    let mail = [];
    try { mail = await deps.received(ws, inbox); } catch { continue; }
    for (const m of mail) {
      const from = fromAddress(m);
      const body = `${m.subject || ''} ${m.body?.text || m.content_preview || ''}`.toLowerCase();
      if (BOUNCE_FROM.test(from)) {
        const hit = logs.find((l) => body.includes(lower(l.recipient)) && !l.bounced_at);
        if (!hit) continue;
        hit.bounced_at = nowIso;
        await store.patchLog(hit.id, { status: 'bounced', bounced_at: nowIso });
        if (s.safety.stopOnBounce) await store.stopPerson(ws, lower(hit.recipient), 'bounced');
        emit(ws, 'send.result', { id: hit.id, email: inbox, recipient: hit.recipient, status: 'bounced', campaignId: hit.campaign_id });
        continue;
      }
      const hit = logs.find((l) => lower(l.recipient) === from && !l.replied_at && String(m.timestamp_email || m.timestamp_created || '') >= String(l.sent_at));
      if (!hit) continue;
      hit.replied_at = nowIso;
      await store.patchLog(hit.id, { status: 'replied', replied_at: nowIso });
      if (s.safety.stopOnReply) await store.stopPerson(ws, from, 'replied');
      emit(ws, 'send.result', { id: hit.id, email: inbox, recipient: hit.recipient, status: 'replied', campaignId: hit.campaign_id });
      emit(ws, 'reply.new', { email: inbox, from, campaignId: hit.campaign_id });
      await forwardReply(ws, s, deps, inbox, m).catch(() => {});
    }
  }
}

const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/**
 * Forward a reply to the addresses of the first matching active forwarding rule (needs the inbox's login).
 * Subject "Campaign reply from <lead>: <their subject>", Reply-To = the lead, so answering the forward from the team
 * inbox (e.g. info@) goes straight to the lead, not back to the sending inbox.
 */
export async function forwardReply(ws, s, deps, inbox, m) {
  const { rules } = await getForwarding(ws);
  const d = inbox.split('@')[1];
  const rule = rules.find((r) => r.active && (r.match.type === 'all' || (r.match.type === 'domain' && r.match.value === d) || (r.match.type === 'inbox' && r.match.value === inbox)));
  if (!rule) return false;
  const conn = mailerConnection((await getCreds(ws))[inbox]);
  if (!conn) return false;
  const lead = fromAddress(m);
  const head = `Campaign reply from ${lead} to ${inbox}. Reply to this email to answer ${lead} directly.`;
  const text = m.body?.text || m.content_preview || '';
  await deps.send(conn, {
    from: inbox, fromName: inboxSettings(s, inbox).senderName || undefined, to: rule.to, replyTo: lead,
    subject: `Campaign reply from ${lead}: ${m.subject || '(no subject)'}`,
    text: `${head}\n\n${text}`,
    html: `<p style="font:14px Arial,sans-serif;color:#555">${esc(head)}</p><hr>${m.body?.html || `<pre style="font:14px Arial,sans-serif;white-space:pre-wrap">${esc(text)}</pre>`}`,
    headers: { 'X-Campaign-Reply': lead },
  });
  return true;
}

/** One workspace. Returns a short word of what happened (tests, logs). */
export async function tickWorkspace(ws, deps) {
  const s = await getSending(ws);
  const tablesOk = await tablesReady();
  const now = deps.now();
  const nowIso = now.toISOString();
  // Replies and bounces are ALWAYS tracked (and replies forwarded), also while sending is switched off (owner, 2026-12-23).
  if (tablesOk) await checkReplies(ws, s, deps, nowIso).catch((e) => { st.lastError = { at: nowIso, message: `replies: ${e.message}` }; });
  if (!s.master.enabled) return 'off';
  if (!tablesOk) return 'needs_db_setup';
  const campaigns = await store.activeCampaigns(ws);
  if (!campaigns.length) return 'idle';
  const [accounts, creds, dnc] = await Promise.all([deps.accounts(ws).catch(() => []), getCreds(ws), getDnc(ws)]);
  const acct = new Map(accounts.map((a) => [lower(a.email), a]));
  const utcToday = nowIso.slice(0, 10);
  const stats = await store.inboxStats(ws, { today: `${utcToday}T00:00:00.000Z`, weekAgo: new Date(now - 7 * 864e5).toISOString() });
  const dnsCache = new Map();
  const domains = [...new Set(campaigns.flatMap((c) => (c.inboxes || []).map(domainOfInbox)))];
  const tracking = await (deps.tracking ? deps.tracking(ws, domains) : getTracking(ws)).catch(() => ({ domains: {} }));
  const trackFor = (inbox, set) => {
    const d = domainOfInbox(inbox); const row = tracking.domains?.[d];
    return { needed: wantsTracking(set), ok: Boolean(row?.ok), host: trackingHostFor(d), error: row?.error || null };
  };
  const ready = async (inbox) => {
    if (!masterOn(s, inbox)) return null; // the switch may be on for some domains only
    const set = inboxSettings(s, inbox);
    const d = inbox.split('@')[1];
    if (!dnsCache.has(d)) dnsCache.set(d, await deps.dns(d).catch(() => null));
    const el = eligibility({ creds: creds[inbox], account: acct.get(inbox) || null, dns: dnsCache.get(d), safety: s.safety, stats: stats[inbox] || {}, master: true, tracking: trackFor(inbox, set) });
    if (!el.canSend || !inWindow(set, now)) return null;
    const st7 = stats[inbox] || {};
    const limit = todayLimit(set, st7.firstDay, zonedNow(now, set.timezone).day);
    if ((st7.sentToday || 0) >= limit) return null;
    const last = st7.lastSentAt ? Date.parse(st7.lastSentAt) : 0;
    if (Date.now() < (st.nextAt.get(inbox) || 0) || +now - last < set.minGapSec * 1000) return null;
    return set;
  };
  let sent = 0;
  for (const c of campaigns) {
    if (c.schedule?.startAt && c.schedule.startAt > nowIso) continue;
    const due = await store.dueRecipients(c.id, nowIso, 10);
    if (!due.length) {
      // Nobody queued anymore: the campaign is finished.
      const { total } = await (await import('../db.js')).rest(`connect_recipients?select=id&campaign_id=eq.${encodeURIComponent(c.id)}&status=eq.queued&limit=1`, { count: true });
      if (!total) { await store.setCampaignStatus(ws, c.id, 'finished'); emit(ws, 'campaign.updated', { id: c.id, status: 'finished' }); }
      continue;
    }
    for (const r of due) {
      const email = lower(r.email);
      if (onDnc(dnc, email)) { await store.updateRecipient(r.id, { status: 'skipped' }); continue; }
      if (s.safety.oneCampaignPerPerson && await store.inOtherCampaign(ws, email, c.id)) { await store.updateRecipient(r.id, { status: 'skipped' }); continue; }
      const step = (c.steps || [])[r.step];
      if (!step) { await store.updateRecipient(r.id, { status: 'done' }); continue; }
      // The same inbox for the whole sequence; the first step takes the first inbox that may send now.
      const pool = r.inbox ? [lower(r.inbox)] : (c.inboxes || []).map(lower);
      let inbox = null; let set = null;
      for (const i of pool) { set = await ready(i); if (set) { inbox = i; break; } }
      if (!inbox) continue;
      const log = { id: (await import('node:crypto')).randomUUID(), workspace_uuid: ws, campaign_id: c.id, recipient_id: r.id, recipient: email, inbox, step: r.step };
      const msg = renderEmail(step, r, set, { base: trackingBase(tracking, inbox), id: log.id }, { from: inbox });
      try {
        const res = await deps.send(mailerConnection(creds[inbox]), { from: inbox, fromName: set.senderName || undefined, to: [email], subject: msg.subject, text: msg.text, html: msg.html });
        await store.insertLog({ ...log, subject: msg.subject, status: 'delivered', message_id: res?.id || null, sent_at: nowIso });
        const next = (c.steps || [])[r.step + 1];
        await store.updateRecipient(r.id, next ? { step: r.step + 1, inbox, last_sent_at: nowIso, next_at: new Date(+now + (next.delayDays || 1) * 864e5).toISOString() } : { step: r.step + 1, inbox, last_sent_at: nowIso, status: 'done' });
        emit(ws, 'send.result', { id: log.id, email: inbox, recipient: email, status: 'delivered', campaignId: c.id, step: r.step });
        sent += 1;
      } catch (e) {
        await store.insertLog({ ...log, subject: msg.subject, status: 'failed', error: String(e.message).slice(0, 300), sent_at: nowIso });
        emit(ws, 'send.result', { id: log.id, email: inbox, recipient: email, status: 'failed', campaignId: c.id, error: String(e.message).slice(0, 200) });
      }
      const sti = (stats[inbox] ||= { sentToday: 0, sent7: 0, bounced7: 0 });
      sti.sentToday += 1; sti.lastSentAt = nowIso; sti.firstDay ||= utcToday;
      st.nextAt.set(inbox, Date.now() + gapMs(set));
    }
  }
  return sent ? `sent ${sent}` : 'waiting';
}

let ticking = false;
export async function sendingTick(deps = null) {
  if (localSafe() || ticking) return 'skipped';
  ticking = true;
  try {
    const d = deps || await realDeps();
    for (const ws of await d.workspaces()) {
      try {
        const did = await tickWorkspace(ws, d);
        if (/^sent/.test(did)) console.log(`sending (${ws.slice(0, 8)}): ${did}`);
      } catch (e) { st.lastError = { at: new Date().toISOString(), message: String(e.message).slice(0, 300) }; }
    }
    st.lastTick = new Date().toISOString();
    return 'done';
  } finally { ticking = false; }
}

export function startSendingTick({ everyMs = 60000 } = {}) {
  if (st.timer || localSafe() || process.env.SENDING_TICK === 'off') return false;
  st.timer = setInterval(() => { sendingTick().catch((e) => { st.lastError = { at: new Date().toISOString(), message: e.message }; }); }, everyMs);
  st.timer.unref?.();
  return true;
}
export function stopSendingTick() { clearInterval(st.timer); st.timer = null; }
export const _resetTick = () => st.nextAt.clear();
