import { useCallback, useEffect, useRef, useState } from 'react'
import { Flame, RefreshCw } from 'lucide-react'
import { Badge, Button, Field, Modal, inputClass } from '../../ui.jsx'
import { dateTime, num } from '../../format.js'
import { Toggle } from './shared.jsx'

// Instantly (warm-up only) on the Email Campaigns Tool pages: live inbox and warm-up data through our server
// (server/src/instantly). Instantly warms the inboxes up; campaign email goes out from our own sending system.

/** Live Instantly data for this workspace. Refreshes every 2 minutes while a page is open. */
export function useInstantly(api) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(false)
  const alive = useRef(true)
  const load = useCallback(async (force) => {
    if (!api?.instantly) return
    setLoading(true)
    try {
      const d = await api.instantly(force)
      if (alive.current) { setData(d); setError(null) }
    } catch (e) { if (alive.current) setError(e.message) } finally { if (alive.current) setLoading(false) }
  }, [api])
  useEffect(() => {
    alive.current = true
    load(false)
    const t = setInterval(() => load(false), 120000)
    return () => { alive.current = false; clearInterval(t) }
  }, [load])
  return { data, error, loading, reload: load }
}

export function LiveNote({ data, loading, onRefresh }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted">
      <span>Live from Instantly{data?.fetchedAt ? `, updated ${dateTime(data.fetchedAt)}` : ''}</span>
      <Button variant="small" onClick={() => onRefresh(true)} loading={loading}><RefreshCw size={12} aria-hidden /> Refresh</Button>
    </div>
  )
}

export function NotConnected({ data, error }) {
  if (error) return <div role="alert" className="rounded-[14px] border border-bad/30 bg-bad-bg px-4 py-3 text-[12.5px] text-bad">Instantly: {error}</div>
  if (data && !data.configured) {
    return (
      <div className="rounded-[14px] border border-banner-line bg-banner px-4 py-3 text-[12.5px] text-info">
        <span className="font-semibold">Instantly is not connected.</span> {data.reason} Inbox and warm-up numbers appear here once it is.
      </div>
    )
  }
  return null
}

export const AccountStatus = ({ s }) => <Badge tone={s.tone} title={s.message || s.hint}>{s.label}</Badge>
export const WarmupBadge = ({ w }) => <Badge tone={w.tone} title={w.hint}>{w.on ? <span className="inline-flex items-center gap-1"><Flame size={11} aria-hidden />{w.label}</span> : w.label}</Badge>

export function scoreTone(score) {
  if (score == null) return 'neutral'
  return score >= 90 ? 'ok' : score >= 75 ? 'warn' : 'bad'
}

const RING_COLOR = { ok: 'text-ok', warn: 'text-warn', bad: 'text-bad', neutral: 'text-muted' }

/**
 * Circular health meter (0-100). score null = no score yet: a dashed grey ring with `empty` in the middle.
 * Green 90+, amber 75-89, red below 75. The faint tick on the ring marks the 90% goal.
 */
export function HealthRing({ score, size = 44, empty = '—', title }) {
  const stroke = size >= 40 ? 5 : 4
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const has = score != null
  const pct = has ? Math.max(0, Math.min(100, score)) : 0
  // 90% goal tick, clockwise from the top.
  const goal = 0.9 * 2 * Math.PI
  const tx = size / 2 + r * Math.sin(goal)
  const ty = size / 2 - r * Math.cos(goal)
  return (
    <span className={`relative inline-flex shrink-0 items-center justify-center ${RING_COLOR[scoreTone(has ? score : null)]}`}
      style={{ width: size, height: size }} title={title} role="img" aria-label={has ? `Health ${score}%` : `Health: ${empty}`}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="absolute inset-0 -rotate-90" aria-hidden>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="currentColor" strokeOpacity={has ? 0.15 : 0.35}
          strokeWidth={stroke} strokeDasharray={has ? undefined : '3 4'} />
        {has && pct > 0 && (
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="currentColor" strokeWidth={stroke} strokeLinecap="round"
            strokeDasharray={`${(pct / 100) * c} ${c}`} style={{ transition: 'stroke-dasharray 600ms ease' }} />
        )}
      </svg>
      {has && <span className="absolute h-1.5 w-1.5 rounded-full bg-ink/30" style={{ left: tx - 3, top: ty - 3 }} aria-hidden />}
      <span className={`relative font-mono font-semibold ${size >= 40 ? 'text-[12px]' : 'text-[10px]'} ${has ? 'text-ink' : 'text-muted'}`}>
        {has ? score : empty}
      </span>
    </span>
  )
}

/** Health score of one inbox: Instantly's warm-up health (warm-up emails that landed in the inbox, last 7 days). */
export function Score({ w }) {
  const title = 'Instantly health score: warm-up emails that landed in the inbox, last 7 days. Aim for 90% or more.'
  if (!w.on && !w.totals.sent) return <span className="inline-flex items-center gap-2"><HealthRing score={null} size={32} title="Warm-up is off" /><span className="text-[11px] text-muted">off</span></span>
  if (!w.totals.sent) return <span className="inline-flex items-center gap-2"><HealthRing score={null} size={32} title={title} /><span className="text-[11px] leading-tight text-muted">starts after<br />00:00 UTC</span></span>
  return <HealthRing score={w.score} size={32} title={title} />
}

export const incrementText = (inc) => (inc == null ? 'not set' : inc === 'disabled' ? 'full limit from day one' : `+${inc} a day`)
const pctOrDash = (v) => (v == null ? '—' : `${v}%`)
const yesNo = (v) => (v == null ? '—' : v ? 'On' : 'Off')

/** Bars of the daily warm-up: inbox (green) and spam (red) per day. */
export function DailyBars({ daily }) {
  const days = daily.slice(-30)
  if (!days.length) return <p className="text-[12px] text-muted">No warm-up emails yet. Instantly starts sending after the next 00:00 UTC once warm-up is on.</p>
  const max = Math.max(...days.map((d) => d.sent), 1)
  return (
    <div>
      <div className="flex h-28 items-end gap-1">
        {days.map((d) => (
          <div key={d.date} className="flex flex-1 flex-col justify-end" title={`${d.date}: ${d.sent} sent, ${d.inbox} inbox, ${d.spam} spam, ${d.received} received`}>
            <div className="bg-bad" style={{ height: `${(d.spam / max) * 100}%` }} />
            <div className="bg-ok" style={{ height: `${(d.inbox / max) * 100}%` }} />
            {d.sent > d.inbox + d.spam && <div className="bg-ink/20" style={{ height: `${((d.sent - d.inbox - d.spam) / max) * 100}%` }} />}
          </div>
        ))}
      </div>
      <div className="mt-1 flex justify-between font-mono text-[10px] text-muted"><span>{days[0].date}</span><span>{days[days.length - 1].date}</span></div>
      <div className="mt-1 flex gap-3 text-[11px] text-secondary">
        <span><span className="mr-1 inline-block h-2 w-2 bg-ok" />Inbox</span>
        <span><span className="mr-1 inline-block h-2 w-2 bg-bad" />Spam</span>
        <span><span className="mr-1 inline-block h-2 w-2 bg-ink/20" />Not placed yet</span>
      </div>
    </div>
  )
}

const Row = ({ k, v }) => (
  <div className="flex justify-between gap-3 border-b border-line py-1.5 text-[12.5px] last:border-0">
    <span className="text-secondary">{k}</span><span className="text-right font-medium text-ink">{v}</span>
  </div>
)

/** Everything Instantly knows about one inbox. */
export function InboxDetail({ a, canEdit, onSettings, onClose }) {
  const w = a.warmup; const s = a.settings
  return (
    <Modal title={a.email} subtitle={[a.name, a.provider, a.domain].filter(Boolean).join(' · ')} onClose={onClose} wide>
      <div className="space-y-5">
        {a.status.message && <p role="alert" className="rounded-input border border-bad/30 bg-bad-bg px-3 py-2 text-[12px] text-bad">Instantly error: {a.status.message}</p>}
        <div className="grid gap-5 md:grid-cols-2">
          <div>
            <h3 className="mb-1 text-[12px] font-semibold uppercase tracking-wider text-muted">Status</h3>
            <Row k="Mailbox" v={<AccountStatus s={a.status} />} />
            <Row k="Warm-up" v={<WarmupBadge w={w} />} />
            <Row k="Health score (7 days)" v={<Score w={w} />} />
            <Row k="Warming since" v={w.startedAt ? `${dateTime(w.startedAt)} (${w.days} day${w.days === 1 ? '' : 's'})` : 'Not started'} />
            <Row k="Ready for campaigns" v={w.on && w.days >= 14 && w.score >= 90 ? <Badge tone="ok">Yes</Badge> : <span className="text-[12px] text-secondary">after 14+ days and 90%+</span>} />
            <Row k="Connected to Instantly" v={a.connectedAt ? dateTime(a.connectedAt) : '—'} />
          </div>
          <div>
            <h3 className="mb-1 text-[12px] font-semibold uppercase tracking-wider text-muted">Warm-up emails</h3>
            <Row k="Last 7 days: sent" v={num(w.last7.sent)} />
            <Row k="Last 7 days: landed in inbox" v={num(w.last7.inbox)} />
            <Row k="Last 7 days: landed in spam" v={num(w.last7.spam)} />
            <Row k="Last 7 days: received" v={num(w.last7.received)} />
            <Row k="All time: sent / inbox / spam" v={`${num(w.totals.sent)} / ${num(w.totals.inbox)} / ${num(w.totals.spam)}`} />
          </div>
        </div>

        <div>
          <h3 className="mb-2 text-[12px] font-semibold uppercase tracking-wider text-muted">Every day</h3>
          <DailyBars daily={w.daily} />
        </div>

        <div className="grid gap-5 md:grid-cols-2">
          <div>
            <div className="mb-1 flex items-center justify-between">
              <h3 className="text-[12px] font-semibold uppercase tracking-wider text-muted">Warm-up settings</h3>
              {canEdit && <Button variant="small" onClick={onSettings}>Change</Button>}
            </div>
            <Row k="Warm-up emails per day (max)" v={s.limit ?? 'Instantly default'} />
            <Row k="Daily increase" v={incrementText(s.increment)} />
            <Row k="Reply rate" v={pctOrDash(s.replyRatePct)} />
            <Row k="Open rate" v={pctOrDash(s.openRatePct)} />
            <Row k="Mark as important" v={pctOrDash(s.importantRatePct)} />
            <Row k="Saved from spam" v={pctOrDash(s.spamSaveRatePct)} />
            <Row k="Read emulation" v={yesNo(s.readEmulation)} />
            <Row k="Weekdays only" v={yesNo(s.weekdayOnly)} />
            <Row k="Warm the tracking domain" v={yesNo(s.warmTrackingDomain)} />
          </div>
          <div>
            <h3 className="mb-1 text-[12px] font-semibold uppercase tracking-wider text-muted">Gmail filter</h3>
            <Row k="Warm-up filter tag" v={s.filterTag ? <span className="font-mono">{s.filterTag}</span> : 'Shown in Instantly once warm-up is on'} />
            <p className="mt-2 text-[12px] text-secondary">
              In this Gmail inbox: Settings, Filters and Blocked Addresses, Create a new filter. Put the tag in Subject and in
              Has the words, then Skip the Inbox and label it "Instantly Warmup". Never delete warm-up emails.
            </p>
            <h3 className="mb-1 mt-4 text-[12px] font-semibold uppercase tracking-wider text-muted">Instantly's own sending (not used)</h3>
            <Row k="Campaign limit in Instantly" v={a.instantlyCampaign.dailyLimit ?? '—'} />
            <Row k="Tracking domain" v={a.trackingDomain ? `${a.trackingDomain.name} (${a.trackingDomain.status || 'unknown'})` : 'None'} />
            <p className="mt-1 text-[11px] text-muted">Campaigns go out from our own sending system, not from Instantly.</p>
          </div>
        </div>
      </div>
    </Modal>
  )
}

/** Change warm-up settings for one or more inboxes. */
export function SettingsModal({ accounts, meta, api, onDone, onClose }) {
  const first = accounts[0]?.settings || {}
  const rec = meta?.recommended || { limit: 10, increment: '1', replyRatePct: 30 }
  const [f, setF] = useState(() => ({
    limit: first.limit ?? rec.limit,
    increment: first.increment && first.increment !== '0' ? first.increment : rec.increment,
    replyRatePct: first.replyRatePct ?? rec.replyRatePct,
    openRatePct: first.openRatePct ?? '',
    importantRatePct: first.importantRatePct ?? '',
    spamSaveRatePct: first.spamSaveRatePct ?? '',
    readEmulation: first.readEmulation ?? false,
    weekdayOnly: first.weekdayOnly ?? false,
    warmTrackingDomain: first.warmTrackingDomain ?? false,
  }))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const set = (p) => setF((x) => ({ ...x, ...p }))
  const recommended = () => set({ limit: rec.limit, increment: rec.increment, replyRatePct: rec.replyRatePct })

  const submit = async (e) => {
    e.preventDefault()
    setBusy(true); setError(null)
    const settings = { ...f, limit: Number(f.limit), replyRatePct: Number(f.replyRatePct) }
    for (const k of ['openRatePct', 'importantRatePct', 'spamSaveRatePct']) if (settings[k] === '' || settings[k] == null) delete settings[k]
    try {
      await api.instantlySettings(accounts.map((a) => a.email), settings)
      onDone()
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }

  return (
    <Modal title="Warm-up settings" subtitle={accounts.length === 1 ? accounts[0].email : `${accounts.length} inboxes`} onClose={onClose} wide>
      <form onSubmit={submit} className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-input bg-bone px-3 py-2 text-[12px] text-secondary">
          <span>Instantly's advice for new domains: {rec.limit} a day, +{rec.increment} a day, {rec.replyRatePct}% replies. Warm up 2+ weeks before campaigns.</span>
          <Button type="button" variant="small" onClick={recommended}>Use recommended</Button>
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Warm-up emails per day (max)" hint="Instantly suggests 10 for a new inbox.">
            <input type="number" min={1} max={100} required value={f.limit} onChange={(e) => set({ limit: e.target.value })} className={`${inputClass} font-mono`} />
          </Field>
          <Field label="Daily increase" hint="Slow start: adds this many a day up to the max.">
            <select value={f.increment} onChange={(e) => set({ increment: e.target.value })} className={inputClass}>
              {(meta?.increments || ['1', '2', '3', '4', 'disabled']).map((i) => <option key={i} value={i}>{incrementText(i)}</option>)}
            </select>
          </Field>
          <Field label="Reply rate (%)" hint="Share of warm-up emails that get a reply. 30 suggested.">
            <input type="number" min={0} max={100} required value={f.replyRatePct} onChange={(e) => set({ replyRatePct: e.target.value })} className={`${inputClass} font-mono`} />
          </Field>
        </div>
        <details className="rounded-input border border-line px-3 py-2">
          <summary className="cursor-pointer text-[12.5px] font-medium text-ink">Advanced (leave empty to keep Instantly's value)</summary>
          <div className="mt-3 grid gap-4 sm:grid-cols-3">
            <Field label="Open rate (%)"><input type="number" min={0} max={100} value={f.openRatePct} onChange={(e) => set({ openRatePct: e.target.value })} className={`${inputClass} font-mono`} /></Field>
            <Field label="Mark as important (%)"><input type="number" min={0} max={100} value={f.importantRatePct} onChange={(e) => set({ importantRatePct: e.target.value })} className={`${inputClass} font-mono`} /></Field>
            <Field label="Save from spam (%)"><input type="number" min={0} max={100} value={f.spamSaveRatePct} onChange={(e) => set({ spamSaveRatePct: e.target.value })} className={`${inputClass} font-mono`} /></Field>
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-3">
            <Toggle on={!!f.readEmulation} onChange={(v) => set({ readEmulation: v })} label="Read emulation" hint="Opens and scrolls warm-up emails like a person" />
            <Toggle on={!!f.weekdayOnly} onChange={(v) => set({ weekdayOnly: v })} label="Weekdays only" hint="No warm-up on Saturday and Sunday" />
            <Toggle on={!!f.warmTrackingDomain} onChange={(v) => set({ warmTrackingDomain: v })} label="Warm the tracking domain" hint="Only if the inbox has a tracking domain" />
          </div>
        </details>
        <p className="text-[11px] text-muted">Saved straight to Instantly. Changes apply from the next warm-up day (00:00 UTC).</p>
        {error && <p role="alert" className="text-[12.5px] text-err">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" loading={busy}>Save to Instantly</Button>
        </div>
      </form>
    </Modal>
  )
}
