import { Badge, Card } from '../../ui.jsx'
import { pctText, today } from './model.js'

// Inboxes page: the weekly Google Postmaster Tools health check as meters. One meter for "is the weekly check
// done on time", one per domain for its spam rate against the pause limit. Data comes from the weekly check
// log on the Rules page (and each domain's latest spam rate).

const DAY = 86400000
const daysBetween = (a, b) => Math.round((new Date(`${b}T12:00:00`) - new Date(`${a}T12:00:00`)) / DAY)
const addDays = (iso, n) => { const d = new Date(`${iso}T12:00:00`); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10) }

function Meter({ pct, tone, marker }) {
  const color = { ok: 'bg-ok', warn: 'bg-warn', bad: 'bg-bad' }[tone] || 'bg-ink/40'
  return (
    <div className="relative mt-1.5 h-2.5 overflow-hidden rounded-pill bg-bone">
      <div className={`h-full rounded-pill ${color}`} style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} />
      {marker != null && <div className="absolute inset-y-0 w-0.5 bg-ink/70" style={{ left: `${marker}%` }} title="Pause limit" />}
    </div>
  )
}

export default function HealthCheck({ state, base }) {
  const { checks = [], domains = [], rules } = state
  const limit = Number(rules.spamPausePct) || 0.1
  const now = today()
  const last = [...checks].map((c) => c.date).sort().pop() || null
  const since = last ? daysBetween(last, now) : null
  const nextDue = last ? addDays(last, 7) : now
  const late = last ? since - 7 : null

  const weekly = !last
    ? { tone: 'warn', badge: 'not checked yet', text: 'No weekly check logged yet: it is due today.' }
    : late > 0
      ? { tone: 'bad', badge: `overdue by ${late} day${late === 1 ? '' : 's'}`, text: `Last checked ${last}. It was due ${nextDue}.` }
      : { tone: since >= 6 ? 'warn' : 'ok', badge: since >= 6 ? 'due soon' : 'on time', text: `Last checked ${last} (${since} day${since === 1 ? '' : 's'} ago). Next check due ${nextDue}.` }

  // Spam-rate scale: 0 to 3x the pause limit, with the limit marked.
  const scaleMax = limit * 3
  const spamTone = (r) => (r == null ? null : r > limit ? 'bad' : r >= limit / 2 ? 'warn' : 'ok')

  return (
    <Card title="Health check" note="Google Postmaster Tools, checked every week">
      <div className="space-y-5">
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[13px] font-semibold text-ink">Weekly check</span>
            <Badge tone={weekly.tone}>{weekly.badge}</Badge>
          </div>
          <Meter pct={last ? (Math.min(since, 7) / 7) * 100 : 100} tone={weekly.tone} />
          <div className="mt-1 flex flex-wrap justify-between gap-2 text-[12px] text-secondary">
            <span>{weekly.text}</span>
            <a href={`${base}/email/rules`} className="font-semibold text-ink underline underline-offset-2">Log this week's check</a>
          </div>
        </div>

        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[13px] font-semibold text-ink">Spam rate by domain</span>
            <span className="text-[12px] text-secondary">A domain is paused above {pctText(limit)}</span>
          </div>
          {domains.length === 0 ? (
            <p className="mt-1.5 text-[12px] text-muted">No domains yet. Add them on the Domains page.</p>
          ) : (
            <ul className="mt-2 space-y-3">
              {domains.map((d) => {
                const r = d.spamRate == null || d.spamRate === '' ? null : Number(d.spamRate)
                const tone = spamTone(r)
                return (
                  <li key={d.id || d.name}>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                      <span className="font-mono font-medium text-ink">{d.name}</span>
                      {r == null ? <span className="text-muted">not checked yet</span> : (
                        <span><span className="font-mono text-ink">{pctText(r)}</span> <Badge tone={tone}>{tone === 'bad' ? 'above limit: pause' : tone === 'warn' ? 'close to limit' : 'healthy'}</Badge></span>
                      )}
                    </div>
                    <Meter pct={r == null ? 0 : (r / scaleMax) * 100} tone={tone} marker={(limit / scaleMax) * 100} />
                    {d.spamCheckedOn && <div className="mt-0.5 text-[11px] text-muted">Checked {d.spamCheckedOn}</div>}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>
    </Card>
  )
}
