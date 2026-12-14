// Instantly (warm-up only) for the Email Campaigns Tool: pure helpers, no fetch.
// We use Instantly ONLY to warm up our inboxes and watch their health. Campaign email is sent by our own
// sending system, never through Instantly (owner 2026-12-14), so nothing here creates or launches campaigns.
// Field meanings from Instantly's API v2 spec (https://api.instantly.ai/openapi/api_v2.json).

export const ACCOUNT_STATUS = {
  1: ['ok', 'Active', 'Connected and working'],
  2: ['neutral', 'Paused', 'Paused in Instantly: no warm-up, no sending'],
  3: ['info', 'Maintenance', 'Paused by Instantly for maintenance; it resumes on its own'],
  '-1': ['bad', 'Connection error', 'Instantly can no longer sign in to this mailbox: reconnect it'],
  '-2': ['bad', 'Soft bounce error', 'Emails from this mailbox are soft-bouncing'],
  '-3': ['bad', 'Sending error', 'Google refused to send from this mailbox'],
};
export const WARMUP_STATUS = {
  0: ['neutral', 'Off', 'Warm-up is not running'],
  1: ['ok', 'Warming up', 'Warm-up is running'],
  '-1': ['bad', 'Banned', 'Removed from the warm-up pool (usually bounces from a DNS problem)'],
  '-2': ['warn', 'Spam folder unknown', 'Instantly cannot find the spam folder of this mailbox'],
  '-3': ['bad', 'Permanent suspension', 'Permanently removed from the warm-up pool'],
};
export const PROVIDER = { 1: 'IMAP/SMTP', 2: 'Google', 3: 'Microsoft', 4: 'AWS', 8: 'AirMail', 11: 'AirMail Instant' };

// "increment" = warm-up emails added per day until the daily warm-up limit (slow ramp). '0' sends nothing.
export const INCREMENTS = ['1', '2', '3', '4', 'disabled'];
export const RECOMMENDED = { limit: 10, increment: '1', replyRatePct: 30 }; // Instantly help center, new domains

const num = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
// Instantly's spec gives rates as fractions (0.1); show and accept them as percentages.
export const toPct = (v) => { const n = num(v); return n == null ? null : n <= 1 ? Math.round(n * 1000) / 10 : n; };
export const fromPct = (p) => Math.round(Number(p) * 10) / 1000;
export const domainOf = (email) => String(email || '').split('@')[1]?.toLowerCase() || '';
const day = 864e5;

/** One Instantly account, shaped for the pages. analytics = { daily: {date: {...}}, aggregate: {...} } */
export function shapeAccount(a, analytics = {}, now = Date.now()) {
  const [sTone, sLabel, sHint] = ACCOUNT_STATUS[a.status] || ['neutral', `Status ${a.status}`, ''];
  const [wTone, wLabel, wHint] = WARMUP_STATUS[a.warmup_status] || ['neutral', `Warm-up ${a.warmup_status}`, ''];
  const w = a.warmup || {};
  const adv = w.advanced || {};
  const daily = Object.entries(analytics.daily || {})
    .map(([date, d]) => ({ date, sent: d.sent || 0, inbox: d.landed_inbox || 0, spam: d.landed_spam || 0, received: d.received || 0 }))
    .sort((x, y) => x.date.localeCompare(y.date));
  const agg = analytics.aggregate || {};
  const last7 = daily.filter((d) => Date.parse(`${d.date}T00:00:00Z`) >= now - 7 * day);
  const sum = (rows, k) => rows.reduce((s, r) => s + r[k], 0);
  const started = a.timestamp_warmup_start || null;
  const msg = a.status_message && typeof a.status_message === 'object' ? (a.status_message.e_message || a.status_message.response || null) : null;
  return {
    email: a.email,
    domain: domainOf(a.email),
    name: [a.first_name, a.last_name].filter(Boolean).join(' ') || null,
    provider: PROVIDER[a.provider_code] || `Provider ${a.provider_code}`,
    status: { code: a.status, tone: sTone, label: sLabel, hint: sHint, message: msg },
    warmup: {
      code: a.warmup_status, tone: wTone, label: wLabel, hint: wHint, on: a.warmup_status === 1,
      startedAt: started, days: started ? Math.max(0, Math.floor((now - Date.parse(started)) / day)) : null,
      // Live score from warm-up analytics first; the account's stat_warmup_score lags behind (0 after the first emails).
      score: num(agg.health_score) ?? num(a.stat_warmup_score),
      healthLabel: agg.health_score_label || null,
      totals: { sent: num(agg.sent) || 0, inbox: num(agg.landed_inbox) || 0, spam: num(agg.landed_spam) || 0, received: num(agg.received) || 0 },
      last7: { sent: sum(last7, 'sent'), inbox: sum(last7, 'inbox'), spam: sum(last7, 'spam'), received: sum(last7, 'received') },
      daily,
    },
    settings: {
      limit: num(w.limit),
      increment: w.increment == null ? null : String(w.increment),
      replyRatePct: toPct(w.reply_rate),
      filterTag: w.warmup_custom_ftag || null,
      openRatePct: toPct(adv.open_rate),
      importantRatePct: toPct(adv.important_rate),
      spamSaveRatePct: toPct(adv.spam_save_rate),
      readEmulation: adv.read_emulation ?? null,
      weekdayOnly: adv.weekday_only ?? null,
      warmTrackingDomain: adv.warm_ctd ?? null,
    },
    // Instantly's own campaign settings: shown for reference only. We never send campaigns through Instantly.
    instantlyCampaign: { dailyLimit: num(a.daily_limit), sendingGap: num(a.sending_gap), slowRamp: a.enable_slow_ramp ?? null },
    trackingDomain: a.tracking_domain_name ? { name: a.tracking_domain_name, status: a.tracking_domain_status || null } : null,
    setupPending: Boolean(a.setup_pending),
    autofixFailed: a.autofix_failed ?? null,
    connectedAt: a.timestamp_created || null,
    updatedAt: a.timestamp_updated || null,
  };
}

/** Totals for the Overview and the top of the Inboxes page. */
export function summarizeAccounts(accounts) {
  const scored = accounts.filter((a) => a.warmup.on && a.warmup.score != null && a.warmup.totals.sent > 0);
  const s7 = accounts.reduce((t, a) => ({ sent: t.sent + a.warmup.last7.sent, inbox: t.inbox + a.warmup.last7.inbox, spam: t.spam + a.warmup.last7.spam }), { sent: 0, inbox: 0, spam: 0 });
  return {
    total: accounts.length,
    active: accounts.filter((a) => a.status.code === 1).length,
    errors: accounts.filter((a) => Number(a.status.code) < 0).length,
    paused: accounts.filter((a) => a.status.code === 2).length,
    warming: accounts.filter((a) => a.warmup.on).length,
    warmupOff: accounts.filter((a) => a.warmup.code === 0).length,
    warmupProblems: accounts.filter((a) => Number(a.warmup.code) < 0).length,
    avgScore: scored.length ? Math.round(scored.reduce((t, a) => t + a.warmup.score, 0) / scored.length) : null,
    lowScore: scored.filter((a) => a.warmup.score < 90).length,
    last7: { ...s7, inboxPct: s7.sent ? Math.round((1000 * s7.inbox) / (s7.inbox + s7.spam || s7.sent)) / 10 : null },
    domains: [...new Set(accounts.map((a) => a.domain))].sort(),
    byDomain: domainHealth(accounts),
  };
}

/**
 * Health per domain, from Instantly's own warm-up health score of each inbox (stat_warmup_score: share of
 * warm-up emails that landed in the inbox). The domain score is the average of its inboxes' scores, weighted
 * by how many warm-up emails each sent in the last 7 days. state: 'none' (no inboxes), 'off' (no warm-up),
 * 'starting' (warm-up on, nothing sent yet), 'scored'.
 */
export function domainHealth(accounts) {
  const out = {};
  for (const name of [...new Set(accounts.map((a) => a.domain))]) {
    const list = accounts.filter((a) => a.domain === name);
    const s7 = list.reduce((t, a) => ({ sent: t.sent + a.warmup.last7.sent, inbox: t.inbox + a.warmup.last7.inbox, spam: t.spam + a.warmup.last7.spam }), { sent: 0, inbox: 0, spam: 0 });
    const scored = list.filter((a) => a.warmup.score != null && a.warmup.totals.sent > 0);
    const weight = (a) => a.warmup.last7.sent || 1;
    const totalW = scored.reduce((t, a) => t + weight(a), 0);
    const score = scored.length ? Math.round(scored.reduce((t, a) => t + a.warmup.score * weight(a), 0) / totalW) : null;
    const warming = list.filter((a) => a.warmup.on).length;
    const lowest = scored.length ? scored.reduce((m, a) => (a.warmup.score < m.warmup.score ? a : m)) : null;
    out[name] = {
      inboxes: list.length,
      warming,
      problems: list.filter((a) => Number(a.status.code) < 0 || Number(a.warmup.code) < 0).length,
      last7: s7,
      score,
      state: score != null ? 'scored' : warming ? 'starting' : 'off',
      lowest: lowest && lowest.warmup.score < 90 ? { email: lowest.email, score: lowest.warmup.score } : null,
      days: list.reduce((m, a) => Math.max(m, a.warmup.days || 0), 0) || null,
    };
  }
  return out;
}

/** Instantly's DNS check (accounts/test/vitals) by domain. */
export function shapeVitals(res) {
  const rows = [...(res?.success_list || []), ...(res?.failure_list || [])];
  const out = {};
  for (const r of rows) {
    if (!r?.domain) continue;
    const unsure = new Set(r.indeterminate || []);
    const v = (k) => (r[k] ? 'ok' : unsure.has(k) ? 'unknown' : 'missing');
    out[String(r.domain).toLowerCase()] = { mx: v('mx'), spf: v('spf'), dkim: v('dkim'), dmarc: v('dmarc'), allPass: Boolean(r.allPass), indeterminate: [...unsure] };
  }
  return out;
}

const bool = (v) => (v === true || v === false ? v : undefined);
const pctIn = (v, label, errors) => {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100) { errors.push(`${label} must be a percentage from 0 to 100.`); return undefined; }
  return fromPct(n);
};

/**
 * Settings from the page → the PATCH body for Instantly, merged over the account's current warm-up
 * object (so fields the page doesn't send are kept). Returns { body, errors }.
 */
export function warmupPatch(input = {}, current = {}) {
  const errors = [];
  const cur = current.warmup || {};
  const w = { ...cur, advanced: { ...(cur.advanced || {}) } };
  if (input.limit !== undefined && input.limit !== '') {
    const n = Number(input.limit);
    if (!Number.isInteger(n) || n < 1 || n > 100) errors.push('Warm-up emails per day must be a whole number from 1 to 100.');
    else w.limit = n;
  }
  if (input.increment !== undefined) {
    const inc = String(input.increment);
    if (!INCREMENTS.includes(inc)) errors.push('Daily increase must be 1, 2, 3, 4 or "full limit from day one" (0 would send nothing).');
    else w.increment = inc;
  }
  const rr = pctIn(input.replyRatePct, 'Reply rate', errors); if (rr !== undefined) w.reply_rate = rr;
  const or = pctIn(input.openRatePct, 'Open rate', errors); if (or !== undefined) w.advanced.open_rate = or;
  const ir = pctIn(input.importantRatePct, 'Mark-as-important rate', errors); if (ir !== undefined) w.advanced.important_rate = ir;
  const sr = pctIn(input.spamSaveRatePct, 'Spam-save rate', errors); if (sr !== undefined) w.advanced.spam_save_rate = sr;
  for (const [k, api] of [['readEmulation', 'read_emulation'], ['weekdayOnly', 'weekday_only'], ['warmTrackingDomain', 'warm_ctd']]) {
    const b = bool(input[k]); if (b !== undefined) w.advanced[api] = b;
  }
  if (input.filterTag !== undefined) {
    const tag = String(input.filterTag || '').trim();
    if (!/^[\w-]{3,40}$/.test(tag)) errors.push('The warm-up filter tag must be 3 to 40 letters, numbers, - or _.');
    else w.warmup_custom_ftag = tag;
  }
  if (!Object.keys(w.advanced).length) delete w.advanced;
  return { body: { warmup: w }, errors };
}

// ---- campaigns (read-only view of what exists in Instantly) ----
export const CAMPAIGN_STATUS = {
  0: { label: 'Draft', tone: 'neutral' }, 1: { label: 'Active', tone: 'ok' }, 2: { label: 'Paused', tone: 'warn' },
  3: { label: 'Completed', tone: 'neutral' }, 4: { label: 'Running subsequences', tone: 'ok' },
  [-99]: { label: 'Suspended', tone: 'bad' }, [-1]: { label: 'Accounts unhealthy', tone: 'bad' }, [-2]: { label: 'Bounce protection', tone: 'bad' },
};

/** One Instantly campaign + its analytics row (GET /campaigns/analytics) for the Campaigns page. */
export function shapeCampaign(c, a = {}) {
  const st = CAMPAIGN_STATUS[c.status] || { label: `Status ${c.status}`, tone: 'neutral' };
  const n = (v) => (v == null ? 0 : Number(v) || 0);
  return {
    id: c.id,
    name: c.name || 'Untitled',
    status: st.label,
    statusTone: st.tone,
    from: Array.isArray(c.email_list) ? c.email_list : [],
    steps: (c.sequences?.[0]?.steps || []).length,
    subject: c.sequences?.[0]?.steps?.[0]?.variants?.[0]?.subject || null,
    leads: n(a.leads_count),
    contacted: n(a.contacted_count),
    sent: n(a.emails_sent_count),
    opens: c.open_tracking ? n(a.open_count_unique ?? a.open_count) : null,
    replies: n(a.reply_count_unique ?? a.reply_count),
    bounced: n(a.bounced_count),
    tracking: { opens: Boolean(c.open_tracking), links: Boolean(c.link_tracking), textOnly: Boolean(c.text_only) },
    createdAt: c.timestamp_created || null,
    updatedAt: c.timestamp_updated || null,
  };
}

/** A sent email (GET /emails) without its body: who, from, subject, when. */
export function shapeSentEmail(e) {
  return {
    id: e.id,
    from: e.from_address_email || e.eaccount || null,
    to: (Array.isArray(e.to_address_email_list) ? e.to_address_email_list.join(', ') : e.to_address_email_list) || e.lead || null,
    subject: e.subject || null,
    sentAt: e.timestamp_email || e.timestamp_created || null,
    kind: e.ue_type === 2 ? 'reply received' : e.ue_type === 1 || e.ue_type == null ? 'sent' : 'other',
  };
}

// ---- mailbox (Gmail-style, read-only) ----
export const MAIL_FOLDERS = ['inbox', 'sent', 'all', 'unread'];

const addrList = (v) => (Array.isArray(v) ? v : String(v || '').split(/\s*,\s*/)).filter(Boolean);
const plain = (html) => String(html || '').replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ').replace(/<br\s*\/?>|<\/p>|<\/div>/gi, '\n')
  .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
  .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();

/** One email for the list: no body, a short snippet. `account` = the inbox being viewed. */
export function shapeMailItem(e, account = null) {
  const text = e.body?.text || plain(e.body?.html);
  const received = e.ue_type === 2;
  return {
    id: e.id,
    threadId: e.thread_id || e.id,
    account: e.eaccount || account,
    folder: received ? 'inbox' : 'sent',
    from: e.from_address_email || null,
    to: addrList(e.to_address_email_list),
    cc: addrList(e.cc_address_email_list),
    subject: e.subject || '(no subject)',
    snippet: (e.content_preview || text || '').replace(/\s+/g, ' ').trim().slice(0, 160),
    at: e.timestamp_email || e.timestamp_created || null,
    unread: Boolean(e.is_unread),
    campaignId: e.campaign_id || null,
    lead: e.lead || null,
    step: e.step ?? null,
  };
}

/** One email in a thread, with its body (html is shown in a sandboxed frame by the client). */
export function shapeMailMessage(e) {
  return { ...shapeMailItem(e), html: e.body?.html || null, text: e.body?.text || (e.body?.html ? plain(e.body.html) : null) };
}
