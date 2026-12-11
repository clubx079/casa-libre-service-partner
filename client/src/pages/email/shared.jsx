import { Info } from 'lucide-react'
import { Badge } from '../../ui.jsx'
import { DNS, INBOX, MV, WARMUP } from './model.js'

// Shared pieces for the Email Campaigns Tool pages.

export function EngineNotice({ children }) {
  return (
    <div className="flex items-start gap-3 rounded-[14px] border border-banner-line bg-banner px-4 py-3 text-[12px] text-info">
      <Info size={15} className="mt-0.5 shrink-0" aria-hidden />
      <p>
        <span className="font-semibold">Sending engine: not connected yet.</span>{' '}
        {children || 'Set up inboxes, domains, lists and campaign drafts here. Nothing is sent, and everything is saved in this browser for this workspace.'}
      </p>
    </div>
  )
}

export function InboxStatus({ status, title }) {
  const [tone, label, hint] = INBOX[status] || ['neutral', status, '']
  return <Badge tone={tone} title={title || hint}>{label}</Badge>
}

export function WarmupStatus({ state }) {
  const [tone, label] = WARMUP[state] || WARMUP.pending
  return <Badge tone={tone} title="Instantly warm-up">{label}</Badge>
}

export function DnsStatus({ state }) {
  const [tone, label] = DNS[state] || DNS.unknown
  return <Badge tone={tone}>{label}</Badge>
}

export function MvStatus({ state }) {
  const [tone, label] = MV[state] || MV.not_checked
  return <Badge tone={tone}>{label}</Badge>
}

/** A table inside the app's standard bordered card. */
export function TableCard({ minWidth = 720, head, children, empty }) {
  return (
    <div className="overflow-hidden rounded-[14px] border border-line bg-card">
      {empty || (
        <div className="cl-scroll overflow-x-auto">
          <table className="w-full text-left" style={{ minWidth }}>
            <thead className="border-b border-line bg-bone">
              <tr className="text-[10px] font-semibold uppercase tracking-wider text-muted">
                {head.map((h) => {
                  const [label, right] = Array.isArray(h) ? h : [h]
                  return <th key={label} className={`px-4 py-2.5 ${right ? 'text-right' : ''}`}>{label}</th>
                })}
              </tr>
            </thead>
            <tbody>{children}</tbody>
          </table>
        </div>
      )}
    </div>
  )
}

/** Pill buttons for picking one value (same look as the Users page role picker). */
export function Choice({ options, value, onChange }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map(([v, label, hint]) => (
        <button key={v} type="button" onClick={() => onChange(v)} aria-pressed={value === v} title={hint}
          className={`rounded-pill border px-3.5 py-1.5 text-[13px] font-medium transition-colors ${value === v ? 'border-ink bg-ink text-white' : 'border-line bg-card text-body hover:bg-ink/5'}`}>
          {label}
        </button>
      ))}
    </div>
  )
}

export function Toggle({ on, onChange, label, hint }) {
  return (
    <label className="flex cursor-pointer items-start gap-3">
      <button type="button" role="switch" aria-checked={on} onClick={() => onChange(!on)}
        className={`relative mt-0.5 h-5 w-9 shrink-0 rounded-pill transition-colors ${on ? 'bg-ok' : 'bg-ink/20'}`}>
        <span className={`absolute top-0.5 h-4 w-4 rounded-pill bg-white transition-all ${on ? 'left-[18px]' : 'left-0.5'}`} />
      </button>
      <span className="min-w-0">
        <span className="block text-[13px] font-medium text-ink">{label}</span>
        {hint && <span className="block text-[11px] text-muted">{hint}</span>}
      </span>
    </label>
  )
}

/** A thin progress bar with a label, e.g. "1 of 9 domains". */
export function Progress({ value, max, label }) {
  const p = max ? Math.min(100, (value / max) * 100) : 0
  return (
    <div>
      <div className="flex justify-between text-[11px] text-ink/60">
        <span>{label}</span><span className="font-mono">{value} of {max}</span>
      </div>
      <div className="mt-1 h-1.5 overflow-hidden rounded-pill bg-bone">
        <div className="h-full rounded-pill bg-ink" style={{ width: `${Math.max(p, value ? 3 : 0)}%` }} />
      </div>
    </div>
  )
}
