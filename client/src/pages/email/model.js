// Pure helpers and labels for the Email Campaigns Tool (no components here).
import { RAMP, TARGET } from './seed.js'

export const LAUNCH_BLOCKED = 'Sending engine not connected yet'

export const INBOX = {
  connected: ['ok', 'Connected', 'Signed in and ready to warm up or send'],
  warming: ['info', 'Warming', 'Warm-up is running; the daily limit follows the ramp'],
  ready: ['ok', 'Ready', 'Warmed up and ready to send'],
  paused: ['neutral', 'Paused', 'Not used for sending'],
  signin: ['warn', 'Sign-in needed', 'The inbox must be signed in again before it can be used'],
}
export const INBOX_STATUSES = Object.entries(INBOX).map(([value, [, label]]) => [value, label])

export const WARMUP = { on: ['ok', 'On'], off: ['bad', 'Off'], pending: ['warn', 'Pending'] }
export const WARMUP_STATES = Object.entries(WARMUP).map(([value, [, label]]) => [value, label])

export const DNS = { ok: ['ok', 'OK'], missing: ['bad', 'Missing'], unknown: ['neutral', 'Unknown'] }
export const DNS_STATES = ['unknown', 'ok', 'missing']

// MillionVerifier result per address.
export const MV = {
  valid: ['ok', 'Valid'],
  invalid: ['bad', 'Invalid'],
  catch_all: ['warn', 'Catch-all'],
  unknown: ['neutral', 'Unknown'],
  not_checked: ['info', 'Not checked'],
}
export const MV_KEYS = Object.keys(MV)

export const SUPPRESSION_REASONS = [
  ['bounced', 'Bounced'],
  ['replied_stop', 'Replied: stop'],
  ['do_not_contact', 'Do not contact'],
]
export const reasonLabel = (r) => SUPPRESSION_REASONS.find(([v]) => v === r)?.[1] || r

export const rampLabel = (stage) => RAMP.find((r) => r.stage === stage)?.label || '—'

export const pctText = (v, digits = 2) => (v == null || Number.isNaN(v) ? '—' : `${Number(v).toFixed(digits)}%`)

export const today = () => new Date().toISOString().slice(0, 10)

export const domainFromEmail = (email) => (email.split('@')[1] || '').trim().toLowerCase()

export const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s || '')

/** Everything the Overview and other pages count from the stored state. */
export function summarize(state) {
  const { inboxes, domains, campaigns, lists, rules, setup } = state
  const by = (s) => inboxes.filter((i) => i.status === s).length
  const active = inboxes.filter((i) => i.status !== 'paused' && i.status !== 'signin')
  const capacity = active.reduce((s, i) => s + (Number(i.dailyLimit) || 0), 0)
  const blockedCapacity = inboxes.filter((i) => i.status === 'signin').reduce((s, i) => s + (Number(i.dailyLimit) || 0), 0)
  const sent = inboxes.reduce((s, i) => s + (Number(i.sentToday) || 0), 0)
  const bounces = inboxes.reduce((s, i) => s + (Number(i.bounces) || 0), 0)
  const dnsIssues = domains.filter((d) => d.spf !== 'ok' || d.dkim !== 'ok' || d.dmarc !== 'ok')
  const rated = domains.filter((d) => d.spamRate != null && d.spamRate !== '')
  const worstSpam = rated.length ? Math.max(...rated.map((d) => Number(d.spamRate))) : null
  const overSpam = rated.filter((d) => Number(d.spamRate) > rules.spamPausePct)
  const contacts = lists.reduce((s, l) => s + l.contacts.length, 0)
  const verifiedLists = lists.filter((l) => l.contacts.length && l.contacts.every((c) => c.mv !== 'not_checked'))
  const targetInboxes = TARGET.domains * TARGET.inboxesPerDomain

  const steps = [
    { label: `Buy ${TARGET.domains} outreach domains (never Casa-Libre domains)`, done: domains.length >= TARGET.domains, progress: `${domains.length} of ${TARGET.domains}`, page: 'domains' },
    { label: 'Set SPF, DKIM and DMARC on every domain', done: domains.length > 0 && dnsIssues.length === 0, progress: `${domains.length - dnsIssues.length} of ${domains.length}`, page: 'domains' },
    { label: `Create ${TARGET.inboxesPerDomain} Google Workspace inboxes per domain`, done: inboxes.length >= targetInboxes, progress: `${inboxes.length} of ${targetInboxes}`, page: 'inboxes' },
    { label: 'Turn on Instantly warm-up for every inbox', done: inboxes.length > 0 && inboxes.every((i) => i.warmup === 'on'), progress: `${inboxes.filter((i) => i.warmup === 'on').length} of ${inboxes.length}`, page: 'inboxes' },
    { label: 'Add every domain to Google Postmaster Tools', done: !!setup.postmaster, manual: 'postmaster', page: 'rules' },
    { label: 'Verify a contact list with MillionVerifier', done: verifiedLists.length > 0, progress: `${verifiedLists.length} of ${lists.length} lists`, page: 'lists' },
    { label: 'Write the first campaign draft', done: campaigns.length > 0, progress: `${campaigns.length} drafts`, page: 'campaigns' },
    { label: 'Connect the sending engine', done: false, progress: 'Not built yet' },
  ]

  return {
    total: inboxes.length,
    connected: by('connected') + by('ready'),
    warming: by('warming'),
    paused: by('paused'),
    signin: by('signin'),
    capacity, blockedCapacity, sent, bounces,
    bounceRate: sent ? (bounces / sent) * 100 : null,
    dnsIssues, worstSpam, overSpam, contacts, verifiedLists, targetInboxes, steps,
  }
}

export const rowClass = 'border-b border-line transition-colors last:border-0 hover:bg-bone'
export const cellClass = 'px-4 py-3'
export const removeClass = '!border-bad !text-bad hover:!bg-bad-bg'

/** Pause a domain and every inbox on it; resumeDomain undoes exactly what this paused. */
export function pauseDomain(st, name) {
  return {
    ...st,
    domains: st.domains.map((d) => (d.name === name ? { ...d, status: 'paused' } : d)),
    inboxes: st.inboxes.map((i) => (i.domain === name && i.status !== 'paused' ? { ...i, status: 'paused', resumeTo: i.status, pausedByDomain: true } : i)),
  }
}

export function resumeDomain(st, name) {
  return {
    ...st,
    domains: st.domains.map((d) => (d.name === name ? { ...d, status: 'active' } : d)),
    inboxes: st.inboxes.map((i) => (i.domain === name && i.pausedByDomain ? { ...i, status: i.resumeTo || 'connected', resumeTo: null, pausedByDomain: false } : i)),
  }
}

export const audienceText = (c, lists) => {
  const a = c.audience || {}
  if (a.source === 'list') return `List: ${lists.find((l) => l.id === a.listId)?.name || 'not chosen'}`
  return `Lender leads, grade ${(a.grades || []).join(' / ') || 'none'}${a.verifiedOnly ? ', verified emails only' : ''}`
}
