import { useEffect, useMemo, useState } from 'react'
import { CalendarClock } from 'lucide-react'
import { Badge, Button, Card, Empty, Field, inputClass } from '../../ui.jsx'
import { Toggle } from '../email/shared.jsx'

// Daily lead schedule (Lender runs page): every day the engine keeps finding lenders until it has saved the
// target number of good leads. Frontend only for now: settings are kept per workspace in this browser.

const GROK_MODES = [
  ['auto', 'Bot if connected, else prompt file'],
  ['manual', 'Prompt file only'],
  ['off', 'Skip Grok'],
]
const DAYS = [['mon', 'Mon'], ['tue', 'Tue'], ['wed', 'Wed'], ['thu', 'Thu'], ['fri', 'Fri'], ['sat', 'Sat'], ['sun', 'Sun']]
const ZONES = [
  ['America/New_York', 'New York (ET)'],
  ['America/Chicago', 'Chicago (CT)'],
  ['America/Denver', 'Denver (MT)'],
  ['America/Los_Angeles', 'Los Angeles (PT)'],
  ['Asia/Karachi', 'Karachi (PKT)'],
  ['UTC', 'UTC'],
]
// What the engine collects for each lead. "Must have" = a lead only counts toward the daily target with it.
export const DATA_POINTS = [
  ['website', 'Website', 'Lender site, checked to be a real lender'],
  ['traffic', 'Website traffic', 'Visits per month and Google keywords'],
  ['google_ads', 'Google Ads', 'Running ads, keywords and spend'],
  ['meta_pixel', 'Meta Pixel', 'Facebook / Instagram ads on the site'],
  ['reviews', 'Google reviews', 'Business profile and review count'],
  ['loan_types', 'Loan types and sizes', 'Fix and flip, DSCR, bridge, loan range'],
  ['owner_name', 'Owner name', 'Owner or decision maker, with sources'],
  ['owner_email', 'Owner email', 'Checked with MillionVerifier'],
  ['owner_phone', 'Owner direct phone', 'Direct line or mobile'],
  ['owner_linkedin', 'Owner LinkedIn', 'Profile link'],
  ['business_email', 'Business email', 'Checked with MillionVerifier'],
  ['business_phone', 'Business phone', 'Main line'],
  ['whatsapp', 'WhatsApp', 'Business or owner WhatsApp number'],
]

export const SCHEDULE_DEFAULTS = {
  v: 2,
  enabled: false,
  target: 100,
  grades: { A: true, B: true, C: false },
  time: '06:00',
  timezone: 'America/New_York',
  days: DAYS.map(([k]) => k),
  allStates: true,
  states: 'FL, TX, CA, GA, NC, AZ',
  grokMode: 'auto',
  collect: ['website', 'traffic', 'google_ads', 'meta_pixel', 'reviews', 'loan_types', 'owner_name', 'owner_email', 'owner_phone', 'owner_linkedin', 'business_email', 'business_phone', 'whatsapp'],
  required: ['website', 'owner_name', 'owner_email', 'business_email'],
  maxSpendUsd: 10,
  maxHours: 6,
  maxEmailChecks: 300,
}

const keyFor = (base) => `leadgen:lender-schedule:${base || 'default'}`
function loadSchedule(base) {
  try {
    const saved = JSON.parse(localStorage.getItem(keyFor(base)) || 'null') || {}
    const out = { ...SCHEDULE_DEFAULTS, ...saved, v: 2 }
    // v2: business email became a must-have by default; settings saved before that get it added once.
    if (saved.v !== 2) {
      if (!out.required.includes('business_email')) out.required = [...out.required, 'business_email']
      if (!out.collect.includes('business_email')) out.collect = [...out.collect, 'business_email']
      if (saved.allStates == null) out.allStates = true
      delete out.rotateStates
    }
    return out
  } catch { return { ...SCHEDULE_DEFAULTS, v: 2 } }
}

/** Next run as "Tue at 06:00 New York (ET)", or null when no day is picked. Exported for tests. */
export function nextRunLabel(s, now = new Date()) {
  if (!s.days?.length || !/^\d{2}:\d{2}$/.test(s.time || '')) return null
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: s.timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(now).map((p) => [p.type, p.value]))
  const today = DAYS.findIndex(([, l]) => l === parts.weekday)
  const nowMin = Number(parts.hour) * 60 + Number(parts.minute)
  const [h, m] = s.time.split(':').map(Number)
  for (let add = 0; add < 8; add++) {
    const [k, label] = DAYS[(today + add) % 7]
    if (!s.days.includes(k)) continue
    if (add === 0 && h * 60 + m <= nowMin) continue
    const zone = ZONES.find(([z]) => z === s.timezone)?.[1] || s.timezone
    return `${add === 0 ? 'Today' : add === 1 ? 'Tomorrow' : label} at ${s.time} ${zone}`
  }
  return null
}

export default function DailySchedule({ base }) {
  const [saved, setSaved] = useState(() => loadSchedule(base))
  const [form, setForm] = useState(saved)
  const [msg, setMsg] = useState(null)
  useEffect(() => { const s = loadSchedule(base); setSaved(s); setForm(s) }, [base])

  const set = (patch) => { setForm((f) => ({ ...f, ...patch })); setMsg(null) }
  const dirty = JSON.stringify(form) !== JSON.stringify(saved)
  const grades = Object.keys(form.grades).filter((g) => form.grades[g])
  const states = form.states.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
  const badState = states.find((s) => !/^[A-Z]{2}$/.test(s))
  const target = Number(form.target)
  const error = !grades.length ? 'Pick at least one grade that counts as a good lead.'
    : !(target >= 1 && target <= 1000) ? 'Good leads per day must be between 1 and 1000.'
      : !form.days.length ? 'Pick at least one day.'
        : !form.allStates && !states.length ? 'Add at least one state, or pick All US states.'
          : !form.allStates && badState ? `States must be 2-letter codes like FL, TX ("${badState}").`
            : null

  const toggleIn = (list, k) => (list.includes(k) ? list.filter((x) => x !== k) : [...list, k])
  const toggleCollect = (k) => {
    const collect = toggleIn(form.collect, k)
    set({ collect, required: collect.includes(k) ? form.required : form.required.filter((x) => x !== k) })
  }
  const toggleRequired = (k) => set({ required: toggleIn(form.required, k), collect: form.collect.includes(k) ? form.collect : [...form.collect, k] })

  const save = (next = form) => {
    localStorage.setItem(keyFor(base), JSON.stringify(next))
    setSaved(next); setForm(next); setMsg('Schedule saved.')
  }
  const flip = (on) => { const next = { ...saved, enabled: on }; save(next) }

  const next = useMemo(() => nextRunLabel(saved), [saved])
  const label = (k) => DATA_POINTS.find(([x]) => x === k)?.[1] || k
  const summary = `Every ${form.days.length === 7 ? 'day' : form.days.map((d) => DAYS.find(([k]) => k === d)[1]).join(', ')} at ${form.time} `
    + `${ZONES.find(([z]) => z === form.timezone)?.[1] || form.timezone}: find lenders in ${form.allStates ? 'all 50 US states' : states.join(', ')} `
    + `until ${target || 0} ${grades.join('/')} leads${form.required.length ? ` with ${form.required.map(label).join(', ').toLowerCase()}` : ''} are saved.`

  return (
    <Card title="Daily lead schedule" note="Runs every day and keeps finding lenders until the day's target of good leads is saved. Lenders already in Lender leads are skipped, so nothing is paid for twice."
      action={<div className="flex items-center gap-3">
        <Badge tone={saved.enabled ? 'ok' : 'neutral'}>{saved.enabled ? 'On' : 'Off'}</Badge>
        <Toggle on={saved.enabled} onChange={flip} label={saved.enabled ? 'Turn off' : 'Turn on'} />
      </div>}>
      <div className="space-y-6">
        {next && saved.enabled && <p className="text-[12px] text-body">Next run: <b>{next}</b></p>}

        <section>
          <h3 className="mb-3 text-[13px] font-semibold text-ink">Daily target</h3>
          <div className="grid gap-4 md:grid-cols-4">
            <Field label="Good leads per day" hint="The run stops once this many are saved">
              <input className={inputClass} type="number" min="1" max="1000" value={form.target} onChange={(e) => set({ target: e.target.value })} />
            </Field>
            <div>
              <span className="mb-1.5 block text-[12px] font-medium text-ink/70">Counts as good</span>
              <div className="flex gap-3 py-2.5 text-[13px] text-body">
                {['A', 'B', 'C'].map((g) => (
                  <label key={g} className="flex items-center gap-1.5"><input type="checkbox" checked={form.grades[g]} onChange={(e) => set({ grades: { ...form.grades, [g]: e.target.checked } })} /> Grade {g}</label>
                ))}
              </div>
            </div>
            <Field label="Start time"><input className={inputClass} type="time" value={form.time} onChange={(e) => set({ time: e.target.value })} /></Field>
            <Field label="Time zone">
              <select className={inputClass} value={form.timezone} onChange={(e) => set({ timezone: e.target.value })}>
                {ZONES.map(([z, l]) => <option key={z} value={z}>{l}</option>)}
              </select>
            </Field>
          </div>
          <div className="mt-3">
            <span className="mb-1.5 block text-[12px] font-medium text-ink/70">Days</span>
            <div className="flex flex-wrap gap-1.5">
              {DAYS.map(([k, l]) => {
                const on = form.days.includes(k)
                return (
                  <button key={k} type="button" onClick={() => set({ days: DAYS.map(([d]) => d).filter((d) => (d === k ? !on : form.days.includes(d))) })}
                    className={`rounded-pill border px-3 py-1 text-[12px] ${on ? 'border-ink bg-ink text-white' : 'border-line bg-card text-body hover:border-ink/40'}`}>{l}</button>
                )
              })}
            </div>
          </div>
        </section>

        <section>
          <h3 className="mb-3 text-[13px] font-semibold text-ink">Where to look</h3>
          <div className="grid gap-4 md:grid-cols-3 md:items-start">
            <div className="md:col-span-2">
              <span className="mb-1.5 block text-[12px] font-medium text-ink/70">States</span>
              <div className="flex flex-wrap gap-4 py-1 text-[13px] text-body">
                <label className="flex items-center gap-2"><input type="radio" name="lender-states" checked={form.allStates} onChange={() => set({ allStates: true })} /> All US states (50 states, rotating)</label>
                <label className="flex items-center gap-2"><input type="radio" name="lender-states" checked={!form.allStates} onChange={() => set({ allStates: false })} /> Only these states</label>
              </div>
              {!form.allStates && (
                <div className="mt-2">
                  <input className={inputClass} value={form.states} onChange={(e) => set({ states: e.target.value })} placeholder="FL, TX" aria-label="States" />
                  <span className="mt-1.5 block text-[11px] text-ink/55">Comma separated, for example FL, TX</span>
                </div>
              )}
            </div>
            <Field label="Grok check">
              <select className={inputClass} value={form.grokMode} onChange={(e) => set({ grokMode: e.target.value })}>
                {GROK_MODES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </Field>
          </div>
        </section>

        <section>
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-[13px] font-semibold text-ink">What to collect</h3>
            <div className="flex gap-3 text-[12px]">
              <button type="button" className="underline text-body" onClick={() => set({ collect: DATA_POINTS.map(([k]) => k) })}>Collect all</button>
              <button type="button" className="underline text-body" onClick={() => set({ required: [] })}>Clear must-haves</button>
            </div>
          </div>
          <p className="mb-3 text-[12px] text-muted">Collect = look for it on every lead. Must have = a lead only counts toward the daily target when this was found.</p>
          <div className="overflow-hidden rounded-input border border-line">
            <table className="w-full text-left">
              <thead className="border-b border-line bg-bone">
                <tr className="text-[10px] font-semibold uppercase tracking-wider text-muted">
                  <th className="px-4 py-2">Data point</th>
                  <th className="px-4 py-2 text-center">Collect</th>
                  <th className="px-4 py-2 text-center">Must have</th>
                </tr>
              </thead>
              <tbody>
                {DATA_POINTS.map(([k, l, hint]) => (
                  <tr key={k} className="border-b border-line last:border-0">
                    <td className="px-4 py-2.5">
                      <div className="text-[13px] font-medium text-ink">{l}</div>
                      <div className="text-[11px] text-muted">{hint}</div>
                    </td>
                    <td className="px-4 py-2.5 text-center"><input type="checkbox" aria-label={`Collect ${l}`} checked={form.collect.includes(k)} onChange={() => toggleCollect(k)} /></td>
                    <td className="px-4 py-2.5 text-center"><input type="checkbox" aria-label={`${l} is a must have`} checked={form.required.includes(k)} onChange={() => toggleRequired(k)} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section>
          <h3 className="mb-3 text-[13px] font-semibold text-ink">Daily limits</h3>
          <div className="grid gap-4 md:grid-cols-3">
            <Field label="Max paid API spend per day (US$)" hint="Claude, DataForSEO and Grok together">
              <input className={inputClass} type="number" min="0" step="0.5" value={form.maxSpendUsd} onChange={(e) => set({ maxSpendUsd: e.target.value })} />
            </Field>
            <Field label="Max email checks per day" hint="MillionVerifier credits">
              <input className={inputClass} type="number" min="0" value={form.maxEmailChecks} onChange={(e) => set({ maxEmailChecks: e.target.value })} />
            </Field>
            <Field label="Stop after (hours)" hint="Even if the target is not reached">
              <input className={inputClass} type="number" min="1" max="24" value={form.maxHours} onChange={(e) => set({ maxHours: e.target.value })} />
            </Field>
          </div>
        </section>

        <div className="rounded-input border border-line bg-bone px-4 py-3 text-[12px] text-body">{summary}</div>

        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" disabled={!dirty || Boolean(error)} onClick={() => save()}>Save schedule</Button>
          {dirty && <Button variant="secondary" onClick={() => { setForm(saved); setMsg(null) }}>Discard changes</Button>}
          {error && <span className="text-[12px] text-bad">{error}</span>}
          {!error && msg && <span className="text-[12px] text-ok">{msg}</span>}
        </div>

        <section>
          <h3 className="mb-3 text-[13px] font-semibold text-ink">Recent days</h3>
          <div className="overflow-hidden rounded-input border border-line">
            <table className="w-full text-left">
              <thead className="border-b border-line bg-bone">
                <tr className="text-[10px] font-semibold uppercase tracking-wider text-muted">
                  <th className="px-4 py-2">Day</th>
                  <th className="px-4 py-2 text-right">Good leads</th>
                  <th className="px-4 py-2 text-right">Checked</th>
                  <th className="px-4 py-2 text-right">Spend</th>
                  <th className="px-4 py-2">Status</th>
                </tr>
              </thead>
            </table>
            <Empty icon={CalendarClock} title="No scheduled days yet" hint="Each day's result shows here: good leads saved against the target, lenders checked and what was spent." />
          </div>
        </section>
      </div>
    </Card>
  )
}
