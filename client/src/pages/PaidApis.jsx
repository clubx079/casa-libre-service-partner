import { useCallback, useEffect, useState } from 'react'
import { Badge, Button, Card, ErrorBanner, Field, Page, inputClass } from '../ui.jsx'
import { dateTime, num } from '../format.js'
import { Toggle } from './email/shared.jsx'

// Admin portal > Paid APIs: daily and monthly limits for Claude, DataForSEO and MillionVerifier, which leads may use
// paid data, and what was spent (server/src/paid, table paid_api_* from sql/010_paid_apis.sql). Applies to every
// workspace: the API keys are shared.

const usd = (n) => `US$${(Number(n) || 0).toFixed(2)}`
const amountText = (unit, v) => (unit === 'checks' ? `${num(v)} checks` : usd(v))
const used = (unit, u) => (unit === 'checks' ? u.calls : u.costUsd)

function Meter({ label, value, limit, unit }) {
  const pct = limit ? Math.min(100, (value / limit) * 100) : 0
  const tone = !limit ? 'bg-ink/30' : pct >= 100 ? 'bg-bad' : pct >= 80 ? 'bg-warn' : 'bg-ok'
  return (
    <div>
      <div className="flex justify-between gap-2 text-[11px] text-secondary">
        <span>{label}</span>
        <span className="font-mono">{amountText(unit, value)} {limit != null ? <span className="text-muted">of {amountText(unit, limit)}</span> : <span className="text-muted">(no limit)</span>}</span>
      </div>
      <div className="mt-1 h-2 overflow-hidden rounded-pill bg-bone">
        <div className={`h-full rounded-pill ${tone}`} style={{ width: `${limit ? Math.max(pct, value ? 2 : 0) : 0}%` }} />
      </div>
    </div>
  )
}

function Days({ days, unit }) {
  if (!days?.length) return <p className="text-[11px] text-muted">No use in the last 31 days.</p>
  const max = Math.max(...days.map((d) => (unit === 'checks' ? d.calls : d.costUsd)), 0.0001)
  return (
    <div className="flex h-12 items-end gap-[3px]" aria-label="Use per day, last 31 days">
      {days.map((d) => {
        const v = unit === 'checks' ? d.calls : d.costUsd
        return <div key={d.day} className="flex-1 rounded-t-sm bg-ink/40" style={{ height: `${Math.max(4, (v / max) * 100)}%` }}
          title={`${d.day}: ${d.calls} calls${unit === 'usd' ? `, ${usd(d.costUsd)}` : ''}${d.skipped ? `, ${d.skipped} stopped by a limit` : ''}`} />
      })}
    </div>
  )
}

const GRADE_OPTIONS = [['A'], ['A', 'B']]
const gradeLabel = (g) => (g.length === 1 ? 'Strong fit only' : 'Strong and medium fit')

function ProviderCard({ id, meta, settings, usage, hasKey, onSave, canEdit = true }) {
  const [f, setF] = useState(() => ({ ...settings }))
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState(null)
  useEffect(() => { setF({ ...settings }) }, [settings])
  const set = (patch) => { setF((x) => ({ ...x, ...patch })); setMsg(null) }
  const unit = meta.unit
  const limitInput = (k) => (
    <input type="number" min="0" step={unit === 'checks' ? '1' : '0.5'} className={`${inputClass} font-mono`}
      value={f[k] ?? ''} placeholder="no limit" onChange={(e) => set({ [k]: e.target.value === '' ? null : e.target.value })} />
  )
  const save = async () => {
    setBusy(true); setMsg(null)
    try {
      const body = { enabled: f.enabled, dailyLimit: f.dailyLimit, monthlyLimit: f.monthlyLimit }
      if (id === 'dataforseo') Object.assign(body, { grades: f.grades, minPoints: f.minPoints })
      if (id === 'claude') Object.assign(body, { whyFitGrades: f.whyFitGrades })
      if (id === 'millionverifier') Object.assign(body, { maxPerLead: f.maxPerLead })
      await onSave(id, body)
      setMsg({ ok: true, text: 'Saved. New limits apply to the next paid call.' })
    } catch (e) { setMsg({ ok: false, text: e.message }) } finally { setBusy(false) }
  }
  const t = usage.today; const m = usage.month

  return (
    <Card title={meta.label} note={meta.what}
      action={<div className="flex gap-1.5">{hasKey ? <Badge tone="ok">Key set</Badge> : <Badge tone="warn">No key on the server</Badge>}{!f.enabled && <Badge tone="bad">Off</Badge>}</div>}>
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-3">
          <Meter label="Today" value={used(unit, t)} limit={settings.dailyLimit} unit={unit} />
          <Meter label="This month" value={used(unit, m)} limit={settings.monthlyLimit} unit={unit} />
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted">
            <span>Today: {num(t.calls)} calls{unit === 'usd' ? `, ${usd(t.costUsd)}` : ''}</span>
            <span>Month: {num(m.calls)} calls{unit === 'usd' ? `, ${usd(m.costUsd)}` : ''}</span>
            {(t.skipped > 0 || m.skipped > 0) && <span className="text-warn">Stopped by a limit: {num(t.skipped)} today, {num(m.skipped)} this month</span>}
          </div>
          <div>
            <div className="mb-1 text-[11px] text-muted">Last 31 days</div>
            <Days days={usage.days} unit={unit} />
          </div>
        </div>

        <div className="space-y-3">
          <Toggle on={Boolean(f.enabled)} onChange={(v) => set({ enabled: v })} label={f.enabled ? 'On' : 'Off'}
            hint={f.enabled ? 'Runs may use it within the limits below.' : 'No calls at all. Runs carry on with the free sources.'} />
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={`Daily limit (${unit === 'checks' ? 'checks' : 'US$'})`} hint="Resets at midnight. Empty = no limit.">{limitInput('dailyLimit')}</Field>
            <Field label={`Monthly limit (${unit === 'checks' ? 'checks' : 'US$'})`} hint="Calendar month. Empty = no limit.">{limitInput('monthlyLimit')}</Field>
          </div>
          {id === 'dataforseo' && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Buy for" hint="Fit level after people and contacts are found. The daily schedule buys it for every lead when it researches the others fully.">
                <select className={inputClass} value={(f.grades || []).join(',')} onChange={(e) => set({ grades: e.target.value.split(',') })}>
                  {GRADE_OPTIONS.map((g) => <option key={g.join(',')} value={g.join(',')}>{gradeLabel(g)}</option>)}
                </select>
              </Field>
              <Field label="Minimum points" hint="0 = any points in those fit levels.">
                <input type="number" min="0" max="100" className={`${inputClass} font-mono`} value={f.minPoints ?? 0} onChange={(e) => set({ minPoints: e.target.value })} />
              </Field>
            </div>
          )}
          {id === 'claude' && (
            <Field label='"Why they fit" sentence by Claude for' hint="Other fit levels get the free template sentence.">
              <select className={inputClass} value={(f.whyFitGrades || []).join(',')} onChange={(e) => set({ whyFitGrades: e.target.value.split(',') })}>
                {GRADE_OPTIONS.map((g) => <option key={g.join(',')} value={g.join(',')}>{gradeLabel(g)}</option>)}
              </select>
            </Field>
          )}
          {id === 'millionverifier' && (
            <Field label="Checks per lead (most)" hint="Stops at the first address that is confirmed or catch-all.">
              <input type="number" min="1" max="6" className={`${inputClass} font-mono`} value={f.maxPerLead ?? 3} onChange={(e) => set({ maxPerLead: e.target.value })} />
            </Field>
          )}
          <div className="flex flex-wrap items-center gap-3">
            {canEdit ? <Button variant="primary" loading={busy} onClick={save}>Save</Button>
              : <span className="text-[12px] text-muted">Only the workspace owner can change these limits.</span>}
            {settings.updatedAt && <span className="text-[11px] text-muted">Last changed {dateTime(settings.updatedAt)}{settings.updatedBy ? ` by ${settings.updatedBy}` : ''}</span>}
          </div>
          {msg && <p role={msg.ok ? 'status' : 'alert'} className={`text-[12px] ${msg.ok ? 'text-ok' : 'text-bad'}`}>{msg.text}</p>}
        </div>
      </div>
    </Card>
  )
}

export default function PaidApis({ api, onAuthError, initial = null, title = 'Paid APIs', canEdit = true }) {
  const [data, setData] = useState(initial)
  const [error, setError] = useState(null)
  const load = useCallback(() => {
    api.paidApis().then((d) => { setData(d); setError(null) }).catch((e) => { setError(e.message); onAuthError?.(e) })
  }, [api, onAuthError])
  useEffect(() => { load(); const t = setInterval(load, 60000); return () => clearInterval(t) }, [load])
  const onSave = async (provider, body) => { await api.savePaidApi(provider, body); load() }

  const monthTotal = data ? Object.entries(data.usage.providers).filter(([p]) => data.providers[p].unit === 'usd').reduce((t, [, u]) => t + u.month.costUsd, 0) : 0

  return (
    <Page title={title} subtitle={title === 'Paid APIs' ? 'Daily and monthly limits for every paid service, and which leads may use them. Applies to all workspaces.' : 'Paid APIs: daily and monthly limits for every paid service, and which leads may use them. Applies to all workspaces.'}>
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {data && (!data.db.configured || data.db.error) && (
        <ErrorBanner>
          {!data.db.configured ? 'No database is set, so limits can\'t be saved and spend only counts until the next restart.'
            : `Database: ${data.db.error}. Until it is fixed, limits use the last saved values and spend counts in memory.`}
        </ErrorBanner>
      )}

      <Card title="When we pay" note="The good-lead rule, checked before every paid call">
        <ul className="list-disc space-y-1.5 pl-5 text-[12.5px] text-body">
          <li><b>Every paid call</b> needs a lead that is not blocked (bank, credit union, not a lender, broker), whose website loads, and that is not already graded C for a reason paid data can't change (big lender, already markets heavily, high-traffic site, website of a namesake).</li>
          <li><b>DataForSEO</b> is bought last, after people and contacts are found, and only for the fit levels set below (the daily schedule can buy it for every lead). It never changes the fit level; it feeds the pitch.</li>
          <li><b>Claude</b> writes the "why they fit" sentence once, at the final fit level, for the fit levels set below. It reads a site or team page only when the free rules can't decide.</li>
          <li><b>MillionVerifier</b> checks the owner's address (at most the number set below per lead) and the business addresses, and never again on a domain it already showed is catch-all.</li>
          <li><b>Nothing is bought twice:</b> answers are kept in the database (30 days for DataForSEO and email checks, 90 days for Claude), also across deploys and re-enrich runs.</li>
          <li>When a limit is reached, a run that is going finishes with the free sources, and the daily lead schedule stops for the day. Each run shows what it spent on the Lender runs page.</li>
        </ul>
        {data && <p className="mt-3 text-[11px] text-muted">Spent this month (Claude + DataForSEO): {usd(monthTotal)} · days end at midnight, {data.timeZone}</p>}
      </Card>

      {!data && !error && <p className="text-[12px] text-muted">Loading…</p>}
      {data && Object.keys(data.providers).map((id) => (
        <ProviderCard key={id} id={id} meta={data.providers[id]} settings={data.settings[id]} usage={data.usage.providers[id]}
          hasKey={data.keys[id]} onSave={onSave} canEdit={canEdit} />
      ))}
    </Page>
  )
}
