import { useCallback, useEffect, useState } from 'react'
import { CalendarClock } from 'lucide-react'
import { Badge, Button, Card, Empty, ErrorBanner, Field, inputClass } from '../../ui.jsx'
import { num } from '../../format.js'
import { Toggle } from '../email/shared.jsx'

// Daily lead schedule (Lender runs page): every day the server keeps finding new lenders, in rounds, until it has
// saved the target number of good leads (server/src/lender/schedule). Settings, progress and past days are in the
// database; this page only shows and edits them.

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
// The last value: always collected (it comes from reading the lender's own site, so it costs nothing extra).
export const DATA_POINTS = [
  ['website', 'Website', 'Lender site, checked to be a real lender', true],
  ['traffic', 'Website traffic', 'Visits per month and Google keywords'],
  ['google_ads', 'Google Ads', 'Running ads, keywords and spend'],
  ['meta_pixel', 'Meta Pixel', 'Facebook / Instagram ads on the site', true],
  ['reviews', 'Google reviews', 'Business profile and review count'],
  ['loan_types', 'Loan types and sizes', 'Fix and flip, DSCR, bridge, loan range', true],
  ['owner_name', 'Owner name', 'Owner or decision maker, with sources'],
  ['owner_email', 'Owner email', 'Checked with MillionVerifier'],
  ['owner_phone', 'Owner direct phone', 'Direct line or mobile'],
  ['owner_linkedin', 'Owner LinkedIn', 'Profile link'],
  ['business_email', 'Business email', 'Checked with MillionVerifier'],
  ['business_phone', 'Business phone', 'Main line', true],
  ['whatsapp', 'WhatsApp', 'Business or owner WhatsApp number', true],
]

const zoneName = (z) => ZONES.find(([x]) => x === z)?.[1] || z
const dayName = (k) => DAYS.find(([x]) => x === k)?.[1] || k
const usd = (n) => `US$${(Number(n) || 0).toFixed(2)}`
const FIELDS = ['target', 'targetMax', 'saveMode', 'enrichOthers', 'grades', 'time', 'timezone', 'days', 'allStates', 'states', 'grokMode', 'collect', 'required', 'minFitPoints', 'maxSpendUsd', 'maxEmailChecks', 'maxHours']

// The engine's fit level (points for lending activity, ads, reviews, traffic, website, owner). Not the same as the
// lead's grade: grade A = good lead (right fit + every must-have), grade B = every other lead.
const FITS = [['A', 'Strong'], ['B', 'Medium'], ['C', 'Weak']]
const SAVE_MODES = [
  ['all', 'Good leads + others', 'Good leads go to Grade A. Every other lender found on the way is saved too, as Grade B, so the database keeps growing.'],
  ['good', 'Good leads only', 'Only good leads show in Lender leads. The others go to the Blocked tab, so they are never researched or paid for again.'],
]
const range = (min, max) => (Number(max) > Number(min) ? `${num(min)} to ${num(max)}` : num(min))
// Which lenders of a round paid data was bought for: only those that could still become a good lead.
const paidText = (w) => {
  if (!w) return ''
  if (!w.yes) return 'no lender could become a good lead, so no paid data was bought'
  return `paid data for ${num(w.yes)} of ${num(w.yes + w.no)} lenders`
}
const whyNot = (w) => Object.entries(w?.why || {}).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${num(n)} ${k}`).join(', ')
const others = (t) => Math.max(0, (t?.saved || 0) - (t?.good || 0))

/** Server settings -> form values (grades as switches, states as text). */
export const toForm = (s) => ({
  ...Object.fromEntries(FIELDS.map((k) => [k, s[k]])),
  grades: { A: s.grades.includes('A'), B: s.grades.includes('B'), C: s.grades.includes('C') },
  states: s.states.join(', '),
})
export const toBody = (f) => ({ ...f, grades: Object.keys(f.grades).filter((g) => f.grades[g]), states: f.states.split(',').map((x) => x.trim().toUpperCase()).filter(Boolean) })

/** "Today at 06:00 New York (ET)" from the server's next start. */
export function nextLabel(n) {
  if (!n) return null
  return `${n.inDays === 0 ? 'Today' : n.inDays === 1 ? 'Tomorrow' : dayName(n.weekday)} at ${n.time} ${zoneName(n.timezone)}`
}

const STATUS = { running: ['info', 'Running'], done: ['ok', 'Target reached'], stopped: ['warn', 'Stopped'], failed: ['bad', 'Failed'] }

export default function DailySchedule({ api, canEdit = true, onChanged, initial = null }) {
  const [view, setView] = useState(initial)
  const [form, setForm] = useState(initial ? toForm(initial.schedule) : null)
  const [msg, setMsg] = useState(null)
  const [error2, setError2] = useState(null)
  const [busy, setBusy] = useState(null)

  const take = useCallback((v, resetForm) => {
    setView(v); setError2(null)
    // While someone is editing, a refresh must not overwrite the form.
    setForm((f) => (f && !resetForm ? f : toForm(v.schedule)))
  }, [])
  const load = useCallback(() => api.lenderSchedule().then((v) => take(v)).catch((e) => setError2(e.message)), [api, take])
  useEffect(() => { load(); const t = setInterval(load, 15000); return () => clearInterval(t) }, [load])

  if (!view || !form) return <Card title="Daily lead schedule">{error2 ? <ErrorBanner>{error2}</ErrorBanner> : <p className="text-[12px] text-muted">Loading…</p>}</Card>
  const saved = view.schedule

  const set = (patch) => { setForm((f) => ({ ...f, ...patch })); setMsg(null) }
  const dirty = JSON.stringify(form) !== JSON.stringify(toForm(saved))
  const grades = Object.keys(form.grades).filter((g) => form.grades[g])
  const states = form.states.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
  const badState = states.find((s) => !/^[A-Z]{2}$/.test(s))
  const target = Number(form.target)
  const targetMax = Number(form.targetMax)
  const error = !grades.length ? 'Pick at least one fit level that can be a good lead.'
    : !(target >= 1 && target <= 500 && targetMax >= 1 && targetMax <= 500) ? 'Good leads per day must be between 1 and 500.'
    : targetMax < target ? 'Good leads per day: "up to" can not be lower than "at least".'
      : !form.days.length ? 'Pick at least one day.'
        : !form.allStates && !states.length ? 'Add at least one state, or pick All US states.'
          : !form.allStates && badState ? `States must be 2-letter codes like FL, TX ("${badState}").`
            : null

  const toggleIn = (list, k) => (list.includes(k) ? list.filter((x) => x !== k) : [...list, k])
  const toggleCollect = (k) => {
    if (DATA_POINTS.find(([x]) => x === k)?.[3]) return
    const collect = toggleIn(form.collect, k)
    set({ collect, required: collect.includes(k) ? form.required : form.required.filter((x) => x !== k) })
  }
  const toggleRequired = (k) => set({ required: toggleIn(form.required, k), collect: form.collect.includes(k) ? form.collect : [...form.collect, k] })

  const act = async (name, fn, text) => {
    setBusy(name); setMsg(null)
    try { take(await fn(), name === 'save'); setMsg({ ok: true, text }); onChanged?.() } catch (e) { setMsg({ ok: false, text: e.message }) } finally { setBusy(null) }
  }
  const save = () => act('save', () => api.saveLenderSchedule(toBody(form)), 'Schedule saved.')
  const flip = (on) => act('flip', () => api.saveLenderSchedule({ enabled: on }), on ? 'Schedule turned on.' : view.running ? 'Schedule turned off. Today\'s run ends after its current round.' : 'Schedule turned off.')

  const label = (k) => DATA_POINTS.find(([x]) => x === k)?.[1] || k
  const summary = `Every ${form.days.length === 7 ? 'day' : form.days.map((d) => DAYS.find(([k]) => k === d)[1]).join(', ')} at ${form.time} `
    + `${ZONES.find(([z]) => z === form.timezone)?.[1] || form.timezone}: find new lenders in ${form.allStates ? 'all US states' : states.join(', ')} `
    + `until ${range(target || 0, targetMax || 0)} good leads (${FITS.filter(([g]) => form.grades[g]).map(([, l]) => l.toLowerCase()).join(' or ')} fit${form.required.length ? `, with ${form.required.map(label).join(', ').toLowerCase()}` : ''}) are saved. `
    + (form.saveMode === 'good' ? 'Other lenders found on the way are left out of the list.' : `Every other lender found on the way is saved as Grade B${form.enrichOthers ? ' and researched with the free sources' : ', with basic research only for weak ones'}.`)
    + ` Paid data is bought only for lenders that can still be a good lead and can reach ${num(form.minFitPoints)} fit points.`

  return (
    <Card title="Daily lead schedule" note="Runs on the server every day and keeps finding new lenders until enough good leads are saved. Lenders already in Lender leads (same website, company name or phone) are skipped before anything is paid for."
      action={<div className="flex items-center gap-3">
        <Badge tone={saved.enabled ? 'ok' : 'neutral'}>{saved.enabled ? 'On' : 'Off'}</Badge>
        {canEdit && <Toggle on={saved.enabled} onChange={flip} label={saved.enabled ? 'Turn off' : 'Turn on'} />}
      </div>}>
      <div className="space-y-6">
        {error2 && <ErrorBanner>{error2}</ErrorBanner>}
        {!view.scheduler.on && <ErrorBanner>The schedule is not running on this server (LEAD_SCHEDULER=off).</ErrorBanner>}
        {view.scheduler.lastError && Date.parse(view.scheduler.lastError.at) > Date.parse(view.scheduler.lastTick || 0) - 60000 && <ErrorBanner>Last problem: {view.scheduler.lastError.message}</ErrorBanner>}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[12px] text-body">{view.running ? <>Running now: <b>{num(view.running.totals?.good)} of {range(view.running.target, view.running.targetMax)}</b> good leads saved{view.running.saveMode === 'good' ? '' : <>, plus <b>{num(others(view.running.totals))}</b> others</>}</> : saved.enabled ? <>Next run: <b>{nextLabel(view.next) || 'no day picked'}</b></> : 'Turned off. Nothing runs by itself.'}</p>
          {canEdit && (view.running
            ? <Button variant="danger" loading={busy === 'stop'} onClick={() => act('stop', api.stopLenderSchedule, 'Stopping. Leads researched so far are saved.')}>Stop today's run</Button>
            : <Button variant="secondary" loading={busy === 'run'} disabled={dirty} title={dirty ? 'Save or discard your changes first' : undefined} onClick={() => act('run', api.runLenderSchedule, 'Run started.')}>Run now</Button>)}
        </div>
        {view.running && <Progress day={view.running} />}

        <section>
          <h3 className="mb-3 text-[13px] font-semibold text-ink">Daily target</h3>
          <div className="grid gap-4 md:grid-cols-4">
            <div>
              <span className="mb-1.5 block text-[12px] font-medium text-ink/70">Good leads per day</span>
              <div className="flex items-center gap-2">
                <input className={inputClass} type="number" min="1" max="500" aria-label="Good leads per day, at least" value={form.target} onChange={(e) => set({ target: e.target.value })} />
                <span className="text-[12px] text-muted">to</span>
                <input className={inputClass} type="number" min="1" max="500" aria-label="Good leads per day, up to" value={form.targetMax} onChange={(e) => set({ targetMax: e.target.value })} />
              </div>
              <span className="mt-1.5 block text-[11px] text-ink/55">Keeps going until at least the first number is saved</span>
            </div>
            <div>
              <span className="mb-1.5 block text-[12px] font-medium text-ink/70">Fit needed for a good lead</span>
              <div className="flex gap-3 py-2.5 text-[13px] text-body">
                {FITS.map(([g, l]) => (
                  <label key={g} className="flex items-center gap-1.5"><input type="checkbox" checked={form.grades[g]} onChange={(e) => set({ grades: { ...form.grades, [g]: e.target.checked } })} /> {l}</label>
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
          <div className="mt-4">
            <span className="mb-1.5 block text-[12px] font-medium text-ink/70">What to save</span>
            <div className="grid gap-2 md:grid-cols-2">
              {SAVE_MODES.map(([k, l, hint]) => (
                <label key={k} className={`flex cursor-pointer items-start gap-2.5 rounded-input border px-3 py-2.5 ${form.saveMode === k ? 'border-ink bg-bone' : 'border-line bg-card hover:border-ink/40'}`}>
                  <input type="radio" name="lender-save-mode" className="mt-0.5" checked={form.saveMode === k} onChange={() => set({ saveMode: k })} />
                  <span><span className="block text-[13px] font-medium text-ink">{l}</span><span className="block text-[11px] text-muted">{hint}</span></span>
                </label>
              ))}
            </div>
            {form.saveMode !== 'good' && (
              <label className="mt-2.5 flex items-start gap-2 text-[13px] text-body">
                <input type="checkbox" className="mt-0.5" checked={form.enrichOthers} onChange={(e) => set({ enrichOthers: e.target.checked })} />
                <span>Research the other leads too<span className="block text-[11px] text-muted">Owner and contacts from the free sources for every saved lead, also the weak ones. Costs nothing: paid data is bought only for lenders that can be a good lead. Off: weak ones get only the website check.</span></span>
              </label>
            )}
          </div>
          <div className="mt-4">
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
                <label className="flex items-center gap-2"><input type="radio" name="lender-states" checked={form.allStates} onChange={() => set({ allStates: true })} /> All US states (a few at a time, in turn)</label>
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
          <p className="mb-3 text-[12px] text-muted">Collect = look for it on every lead. Must have = a lead is only a good lead (Grade A) when this was found.</p>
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
                {DATA_POINTS.map(([k, l, hint, always]) => (
                  <tr key={k} className="border-b border-line last:border-0">
                    <td className="px-4 py-2.5">
                      <div className="text-[13px] font-medium text-ink">{l}</div>
                      <div className="text-[11px] text-muted">{hint}</div>
                    </td>
                    <td className="px-4 py-2.5 text-center"><input type="checkbox" aria-label={`Collect ${l}`} checked={always || form.collect.includes(k)} disabled={always} title={always ? 'Always collected: it comes with reading the website' : undefined} onChange={() => toggleCollect(k)} /></td>
                    <td className="px-4 py-2.5 text-center"><input type="checkbox" aria-label={`${l} is a must have`} checked={form.required.includes(k)} onChange={() => toggleRequired(k)} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section>
          <h3 className="mb-3 text-[13px] font-semibold text-ink">Daily limits</h3>
          <div className="grid gap-4 md:grid-cols-4">
            <Field label="Fit points before paying" hint="Lenders that can't reach this many get free research only. 15 is a medium fit; nearly all good leads had 30 or more.">
              <input className={inputClass} type="number" min="0" max="100" value={form.minFitPoints} onChange={(e) => set({ minFitPoints: e.target.value })} />
            </Field>
            <Field label="Max paid API spend per day (US$)" hint="Claude and DataForSEO together. The limits in Settings also apply.">
              <input className={inputClass} type="number" min="0" step="0.5" value={form.maxSpendUsd} onChange={(e) => set({ maxSpendUsd: e.target.value })} />
            </Field>
            <Field label="Max email checks per day" hint="MillionVerifier credits. The limit in Settings also applies.">
              <input className={inputClass} type="number" min="0" value={form.maxEmailChecks} onChange={(e) => set({ maxEmailChecks: e.target.value })} />
            </Field>
            <Field label="Stop after (hours)" hint="No new round starts after this; the one that is going finishes">
              <input className={inputClass} type="number" min="1" max="23" value={form.maxHours} onChange={(e) => set({ maxHours: e.target.value })} />
            </Field>
          </div>
        </section>

        <div className="rounded-input border border-line bg-bone px-4 py-3 text-[12px] text-body">{summary}</div>

        <div className="flex flex-wrap items-center gap-3">
          {canEdit ? <Button variant="primary" loading={busy === 'save'} disabled={!dirty || Boolean(error)} onClick={save}>Save schedule</Button>
            : <span className="text-[12px] text-muted">Only the workspace owner can change the schedule.</span>}
          {canEdit && dirty && <Button variant="secondary" onClick={() => { setForm(toForm(saved)); setMsg(null) }}>Discard changes</Button>}
          {error && <span className="text-[12px] text-bad">{error}</span>}
          {!error && msg && <span role={msg.ok ? 'status' : 'alert'} className={`text-[12px] ${msg.ok ? 'text-ok' : 'text-bad'}`}>{msg.text}</span>}
        </div>

        <section>
          <h3 className="mb-3 text-[13px] font-semibold text-ink">Recent days</h3>
          <div className="overflow-hidden rounded-input border border-line">
            <table className="w-full text-left">
              <thead className="border-b border-line bg-bone">
                <tr className="text-[10px] font-semibold uppercase tracking-wider text-muted">
                  <th className="px-4 py-2">Day</th>
                  <th className="px-4 py-2 text-right">Good leads (A)</th>
                  <th className="px-4 py-2 text-right">Others (B)</th>
                  <th className="px-4 py-2 text-right">Total saved</th>
                  <th className="px-4 py-2 text-right">Spend</th>
                  <th className="px-4 py-2">Status</th>
                </tr>
              </thead>
              <tbody>
                {view.days.map((d) => <DayRow key={d.id} d={d} />)}
              </tbody>
            </table>
            {!view.days.length && <Empty icon={CalendarClock} title="No scheduled days yet" hint="Each day's result shows here: good leads saved against the target, lenders checked and what was spent." />}
          </div>
        </section>
      </div>
    </Card>
  )
}

const roundPlace = (r) => `${r.source === 'maps' ? `Google Maps: ${r.cities.join('; ')}` : r.states.join(', ')}`

function Progress({ day }) {
  const r = day.rounds[day.rounds.length - 1]
  const pct = Math.min(100, ((day.totals?.good || 0) / day.target) * 100)
  return (
    <div className="rounded-input border border-line bg-bone px-4 py-3">
      <div className="h-2 overflow-hidden rounded-pill bg-card"><div className="h-full rounded-pill bg-ok" style={{ width: `${pct}%` }} /></div>
      {r && <p className="mt-2 text-[12px] text-body">Round {r.n}{r.try > 1 ? ` (try ${r.try} after the last one broke off)` : ''}: up to {r.limit} new lenders in {roundPlace(r)}. Leads are saved and counted when the round ends.</p>}
      {day.now?.doing && <p className="mt-1 text-[12px] text-ink">Right now: {day.now.doing}{day.now.found ? ` (${num(day.now.found)} new lenders found in this round)` : ''}</p>}
      {day.now?.worth && <p className="mt-1 text-[12px] text-body">This round: {paidText(day.now.worth)}{day.now.worth.no ? `. Not paid for: ${whyNot(day.now.worth)}` : ''}.</p>}
    </div>
  )
}

function DayRow({ d }) {
  const [open, setOpen] = useState(false)
  const [tone, label] = STATUS[d.status] || ['neutral', d.status]
  const t = d.totals || {}
  const missing = {}
  for (const r of d.rounds) for (const [k, n] of Object.entries(r.missingPoints || {})) missing[k] = (missing[k] || 0) + n
  const why = Object.entries(missing).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${num(n)} without ${(DATA_POINTS.find(([x]) => x === k)?.[1] || k).toLowerCase()}`)
  return (
    <>
      <tr className="border-b border-line last:border-0 hover:bg-bone">
        <td className="px-4 py-2.5"><button type="button" aria-expanded={open} className="text-left text-[13px] font-medium text-ink hover:underline" onClick={() => setOpen(!open)}>{d.day}</button>{d.manual && <div className="text-[11px] text-muted">started by hand</div>}</td>
        <td className="px-4 py-2.5 text-right font-mono text-xs">{num(t.good)} / {range(d.target, d.targetMax)}</td>
        <td className="px-4 py-2.5 text-right font-mono text-xs">{num(others(t))}{t.hidden ? <div className="text-muted">{num(t.hidden)} left out</div> : null}</td>
        <td className="px-4 py-2.5 text-right font-mono text-xs">{num(t.saved)}</td>
        <td className="px-4 py-2.5 text-right font-mono text-xs">{usd(t.usd)}<div className="text-muted">{num(t.checks)} checks</div></td>
        <td className="px-4 py-2.5"><Badge tone={tone}>{label}</Badge>{d.reason && <div className="mt-1 text-[11px] text-muted">{d.reason}</div>}</td>
      </tr>
      {open && (
        <tr className="border-b border-line bg-bone/50"><td colSpan={6} className="px-4 py-3 text-[12px] text-body">
          {why.length > 0 && <p className="mb-2">Right fit, but not good leads: {why.join(', ')}.</p>}
          <ul className="space-y-1">
            {d.rounds.map((r) => <li key={r.jobId}>Round {r.n}{r.try > 1 ? ` (try ${r.try})` : ''}: {r.status === 'running' ? 'running' : `${num(r.good)} good, ${num(others(r))} others${r.hidden ? `, ${num(r.hidden)} left out` : ''}, ${num(r.minutes)} min${r.worth ? `, ${usd(r.usd)}, ${paidText(r.worth)}` : ''}`}{r.status !== 'completed' && r.status !== 'running' ? `, ${r.status}${r.error ? `: ${r.error}` : ''}` : ''} <span className="text-muted">({roundPlace(r)})</span></li>)}
            {!d.rounds.length && <li>No round was started.</li>}
          </ul>
        </td></tr>
      )}
    </>
  )
}
