import { useState } from 'react'
import { ClipboardList } from 'lucide-react'
import { Badge, Button, Card, Empty, Field, Page, inputClass } from '../../ui.jsx'
import { DEFAULT_RULES } from './seed.js'
import { dropItem, newId } from './store.js'
import { TableCard, Toggle } from './shared.jsx'
import ReplyForwarding from './ReplyForwarding.jsx'
import { cellClass, pauseDomain, pctText, removeClass, rowClass, today } from './model.js'

const ACTIONS = ['No action needed', 'Paused domain', 'Lowered daily limits', 'Fixed DNS records', 'Other']

const addDays = (iso, n) => {
  const d = new Date(`${iso}T12:00:00`)
  d.setDate(d.getDate() + n)
  return d.toISOString().slice(0, 10)
}

export default function Rules({ state, update, live, canEdit }) {
  return (
    <Page title="Deliverability and rules" subtitle="The rules every campaign follows, and the weekly health check of each domain.">
      <RulesForm state={state} update={update} />
      <ReplyForwarding state={state} update={update} live={live} canEdit={canEdit !== false} />
      <WeeklyChecks state={state} update={update} />
    </Page>
  )
}

// ---------- rules ----------

function RulesForm({ state, update }) {
  const [r, setR] = useState(state.rules)
  const [saved, setSaved] = useState(false)
  const set = (patch) => { setR((x) => ({ ...x, ...patch })); setSaved(false) }
  const n = (k) => ({ type: 'number', min: 0, value: r[k], onChange: (e) => set({ [k]: e.target.value === '' ? '' : Number(e.target.value) }), className: `${inputClass} font-mono` })

  const problems = []
  if (!(r.startMin > 0) || !(r.startMax >= r.startMin)) problems.push('The starting range must be at least 1 and the first number the smaller one.')
  if (!(r.rampMin >= r.startMax) || !(r.rampMax >= r.rampMin)) problems.push('The ramped range must start at or above the starting range and the first number must be the smaller one.')
  if (!(r.spamPausePct > 0)) problems.push('The spam pause limit must be above 0%.')
  const warnings = []
  if (r.rampMax > 50) warnings.push('More than 50 emails a day from one inbox is above the plan and risks the domain.')
  if (r.spamPausePct > 0.1) warnings.push('The plan pauses a domain above 0.1% spam; Google starts filtering at 0.3%.')
  if (!r.warmupAlwaysOn) warnings.push('Without warm-up, inbox reputation drops within one or two months.')

  const save = () => { update((st) => ({ ...st, rules: r })); setSaved(true) }
  const dirty = JSON.stringify(r) !== JSON.stringify(state.rules)

  return (
    <Card title="Sending rules" note="Defaults come from the setup plan"
      action={<div className="flex items-center gap-2">
        {saved && !dirty && <span className="text-[12px] text-ok">Saved</span>}
        <Button variant="small" onClick={() => set({ ...DEFAULT_RULES })}>Use plan defaults</Button>
        <Button variant="small" onClick={save} disabled={!dirty || problems.length > 0}>Save rules</Button>
      </div>}>
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-4">
          <h3 className="font-mono text-[10px] uppercase tracking-label text-ink/40">Volume per inbox</h3>
          <div className="grid grid-cols-2 gap-3">
            <Field label="At first: from"><input {...n('startMin')} /></Field>
            <Field label="to (emails a day)"><input {...n('startMax')} /></Field>
            <Field label="After the ramp: from"><input {...n('rampMin')} /></Field>
            <Field label="to, at most"><input {...n('rampMax')} /></Field>
          </div>
          <Field label="Minutes between two emails from the same inbox"><input {...n('minutesBetweenSends')} /></Field>
          <Toggle on={r.rotation} onChange={(rotation) => set({ rotation })} label="Inboxes take turns"
            hint="Each email goes out from the next inbox in line, so no single inbox carries the volume." />
        </div>

        <div className="space-y-4">
          <h3 className="font-mono text-[10px] uppercase tracking-label text-ink/40">Lists and reputation</h3>
          <Toggle on={r.stopAfterBounce} onChange={(stopAfterBounce) => set({ stopAfterBounce })} label="Stop after the first bounce"
            hint="A bounced address goes on the suppression list and is never emailed again." />
          <Toggle on={r.verifyBeforeSend} onChange={(verifyBeforeSend) => set({ verifyBeforeSend })} label="Verify every list with MillionVerifier before sending" />
          <Toggle on={r.onlyValid} onChange={(onlyValid) => set({ onlyValid })} label="Send only to addresses marked valid" hint="Catch-all and unknown addresses are left out." />
          <Toggle on={r.postmasterWeekly} onChange={(postmasterWeekly) => set({ postmasterWeekly })} label="Check Google Postmaster Tools every week" hint="Log each check below." />
          <Field label="Pause a domain above this spam rate (%)"><input {...n('spamPausePct')} step="0.01" /></Field>
          <Toggle on={r.warmupAlwaysOn} onChange={(warmupAlwaysOn) => set({ warmupAlwaysOn })} label="Warm-up stays on permanently"
            hint="Reputation drops within one or two months without it." />
          <Field label="Warm-up plan">
            <input value={r.warmupPlan} onChange={(e) => set({ warmupPlan: e.target.value })} className={inputClass} />
          </Field>
          <label className="flex items-center gap-2 text-[13px] text-ink">
            <input type="checkbox" checked={!!state.setup.postmaster}
              onChange={(e) => update((st) => ({ ...st, setup: { ...st.setup, postmaster: e.target.checked } }))} />
            Every domain is added to Google Postmaster Tools
          </label>
        </div>
      </div>
      {(problems.length > 0 || warnings.length > 0) && (
        <ul className="mt-5 space-y-1 rounded-[14px] bg-warn-bg px-4 py-3 text-[12px] text-warn">
          {[...problems, ...warnings].map((p) => <li key={p}>{p}</li>)}
        </ul>
      )}
    </Card>
  )
}

// ---------- weekly check log ----------

function WeeklyChecks({ state, update }) {
  const { domains, checks, rules } = state
  const [f, setF] = useState({ date: today(), domain: domains[0]?.name || '', spamRate: '', action: ACTIONS[0], note: '' })
  const [error, setError] = useState(null)
  const set = (patch) => setF((x) => ({ ...x, ...patch }))
  const rate = f.spamRate === '' ? null : Number(f.spamRate)
  const over = rate != null && rate > rules.spamPausePct

  const sorted = [...checks].sort((a, b) => b.date.localeCompare(a.date))
  const last = sorted[0]?.date
  const nextDue = last ? addDays(last, 7) : today()
  const overdue = nextDue < today()

  const add = (e) => {
    e.preventDefault()
    if (!f.domain) return setError('Add a domain first, on the Domains page.')
    if (rate == null || Number.isNaN(rate) || rate < 0) return setError('Enter the spam rate shown in Postmaster Tools, for example 0.05.')
    const entry = { id: newId('chk'), ...f, spamRate: rate }
    update((st) => {
      let next = {
        ...st,
        checks: [...st.checks, entry],
        // The domain shows its latest spam rate (only if this check is the newest for it).
        domains: st.domains.map((d) => (d.name === f.domain && (!d.spamCheckedOn || d.spamCheckedOn <= f.date) ? { ...d, spamRate: rate, spamCheckedOn: f.date } : d)),
      }
      if (f.action === 'Paused domain') next = pauseDomain(next, f.domain)
      return next
    })
    setF((x) => ({ ...x, spamRate: '', note: '', action: ACTIONS[0] }))
    setError(null)
  }

  return (
    <Card title="Weekly check log" note="Google Postmaster Tools, once a week for every domain"
      action={<Badge tone={overdue ? 'warn' : 'neutral'}>{last ? `Next check ${overdue ? 'overdue since' : 'due'} ${nextDue}` : 'No checks logged yet'}</Badge>}>
      <form onSubmit={add} className="grid gap-3 md:grid-cols-[140px_1fr_110px_1fr] md:items-end">
        <Field label="Date"><input type="date" value={f.date} onChange={(e) => set({ date: e.target.value })} className={`${inputClass} font-mono`} /></Field>
        <Field label="Domain">
          <select value={f.domain} onChange={(e) => set({ domain: e.target.value })} className={inputClass}>
            {domains.length === 0 && <option value="">No domains yet</option>}
            {domains.map((d) => <option key={d.id} value={d.name}>{d.name}</option>)}
          </select>
        </Field>
        <Field label="Spam rate (%)">
          <input type="number" step="0.01" min="0" value={f.spamRate}
            onChange={(e) => { const v = e.target.value; set({ spamRate: v, action: v !== '' && Number(v) > rules.spamPausePct ? 'Paused domain' : f.action }) }}
            className={`${inputClass} font-mono`} placeholder="0.00" />
        </Field>
        <Field label="Action">
          <select value={f.action} onChange={(e) => set({ action: e.target.value })} className={inputClass}>
            {ACTIONS.map((a) => <option key={a}>{a}</option>)}
          </select>
        </Field>
        <div className="md:col-span-3">
          <Field label="Note (optional)"><input value={f.note} onChange={(e) => set({ note: e.target.value })} className={inputClass} placeholder="Domain reputation, delivery errors, anything unusual" /></Field>
        </div>
        <Button variant="primary" type="submit">Log check</Button>
        {over && (
          <p className="text-[12px] text-warn md:col-span-4">
            Above the {rules.spamPausePct}% limit: the rule is to pause this domain.{f.action === 'Paused domain' ? ' Logging this check pauses the domain and its inboxes.' : ''}
          </p>
        )}
        {error && <p role="alert" className="text-[12.5px] text-err md:col-span-4">{error}</p>}
      </form>

      <div className="mt-5">
        <TableCard minWidth={680} head={['Date', 'Domain', ['Spam rate', true], 'Action', 'Note', ['', true]]}
          empty={checks.length === 0 && <Empty icon={ClipboardList} title="No checks logged yet" hint="Open Google Postmaster Tools each week and log the spam rate of every domain here." />}>
          {sorted.map((c) => (
            <tr key={c.id} className={rowClass}>
              <td className={`${cellClass} font-mono text-xs text-body`}>{c.date}</td>
              <td className={`${cellClass} font-mono text-[12px] text-ink`}>{c.domain}</td>
              <td className={`${cellClass} text-right font-mono text-xs ${c.spamRate > rules.spamPausePct ? 'font-semibold text-bad' : ''}`}>{pctText(c.spamRate)}</td>
              <td className={`${cellClass} text-[12px] text-body`}>{c.action}</td>
              <td className={`${cellClass} text-[12px] text-muted`}>{c.note || '—'}</td>
              <td className={cellClass}>
                <div className="flex justify-end">
                  <Button variant="small" className={removeClass} onClick={() => confirm('Remove this log entry?') && update((st) => ({ ...st, checks: dropItem(st.checks, c.id) }))}>Remove</Button>
                </div>
              </td>
            </tr>
          ))}
        </TableCard>
      </div>
    </Card>
  )
}
