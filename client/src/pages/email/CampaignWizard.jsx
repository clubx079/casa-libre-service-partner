import { useState } from 'react'
import { Check, Plus, Trash2 } from 'lucide-react'
import { Button, Card, Field, Page, inputClass } from '../../ui.jsx'
import { navigate } from '../../router.js'
import { num } from '../../format.js'
import { DEFAULT_SCHEDULE, SAMPLE_LEAD, VARIABLES } from './seed.js'
import { newId, patchItem } from './store.js'
import { Choice, EngineNotice, Toggle } from './shared.jsx'
import { audienceText, LAUNCH_BLOCKED, summarize } from './model.js'

const STEPS = ['Audience', 'Emails', 'Schedule', 'Sending rules', 'Review']
const DAYS = [['mon', 'Mon'], ['tue', 'Tue'], ['wed', 'Wed'], ['thu', 'Thu'], ['fri', 'Fri'], ['sat', 'Sat'], ['sun', 'Sun']]
const TIME_ZONES = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/Asuncion', 'Europe/Berlin']
const GRADES = [['A', 'Grade A', 'Best fit: owner found, active lending, direct contact'], ['B', 'Grade B', 'Good fit, some details missing'], ['C', 'Grade C', 'Weak fit; usually left out']]

const blankStep = (waitDays) => ({ id: newId('stp'), subject: '', body: '', waitDays })

const blankCampaign = () => ({
  name: '',
  status: 'draft',
  audience: { source: 'lender_leads', grades: ['A', 'B'], verifiedOnly: true, listId: null },
  steps: [blankStep(0), blankStep(3)],
  schedule: { ...DEFAULT_SCHEDULE },
})

const fillVars = (text, lead = SAMPLE_LEAD) => (text || '').replace(/\{(\w+)\}/g, (m, k) => (lead[k] != null ? lead[k] : m))

export default function CampaignWizard({ state, update, base, id }) {
  const existing = id ? state.campaigns.find((c) => c.id === id) : null
  const [c, setC] = useState(() => (existing ? structuredClone(existing) : blankCampaign()))
  const [step, setStep] = useState(0)
  const [savedAt, setSavedAt] = useState(null)
  const root = `${base}/email/campaigns`

  if (id && !existing) {
    return (
      <Page title="Campaign not found" back={{ href: root, label: 'Campaigns' }}>
        <p className="text-[13px] text-secondary">This draft was deleted, or it was saved in another browser.</p>
      </Page>
    )
  }

  const set = (patch) => { setC((x) => ({ ...x, ...patch })); setSavedAt(null) }
  const problems = checkCampaign(c, state)

  const save = () => {
    const now = new Date().toISOString()
    const record = { ...c, name: c.name.trim() || 'Untitled campaign', status: 'draft', updatedAt: now }
    if (existing) {
      update((st) => ({ ...st, campaigns: patchItem(st.campaigns, existing.id, record) }))
    } else {
      const fresh = { ...record, id: newId('cmp'), createdAt: now }
      update((st) => ({ ...st, campaigns: [...st.campaigns, fresh] }))
      navigate(`${root}/${fresh.id}`, { replace: true })
    }
    setSavedAt(now)
  }

  return (
    <Page title={existing ? existing.name || 'Untitled campaign' : 'New campaign'} subtitle="Saved as a draft. Nothing is sent from here."
      back={{ href: root, label: 'Campaigns' }}
      actions={<>
        {savedAt && <span className="text-[12px] text-ok">Draft saved</span>}
        <Button onClick={save}>Save draft</Button>
        <span title={LAUNCH_BLOCKED}><Button variant="primary" disabled>Launch</Button></span>
      </>}>
      <EngineNotice>Launch stays off until the sending engine is connected. Drafts are kept in this browser.</EngineNotice>

      <Field label="Campaign name">
        <input value={c.name} onChange={(e) => set({ name: e.target.value })} className={inputClass} placeholder="Private lenders, grade A and B, December" />
      </Field>

      <ol className="flex flex-wrap gap-1.5" aria-label="Steps">
        {STEPS.map((label, i) => (
          <li key={label}>
            <button type="button" onClick={() => setStep(i)} aria-current={step === i ? 'step' : undefined}
              className={`inline-flex items-center gap-2 rounded-pill border px-3.5 py-1.5 text-[13px] font-medium transition-colors ${step === i ? 'border-ink bg-ink text-white' : 'border-line bg-card text-body hover:bg-ink/5'}`}>
              <span className={`font-mono text-[11px] ${step === i ? 'text-white/60' : 'text-muted'}`}>{i + 1}</span>{label}
            </button>
          </li>
        ))}
      </ol>

      {step === 0 && <AudienceStep c={c} set={set} state={state} />}
      {step === 1 && <EmailsStep c={c} set={set} />}
      {step === 2 && <ScheduleStep c={c} set={set} />}
      {step === 3 && <RulesStep c={c} state={state} />}
      {step === 4 && <ReviewStep c={c} state={state} problems={problems} />}

      <div className="flex justify-between gap-2">
        <Button onClick={() => setStep((s) => s - 1)} disabled={step === 0}>Back</Button>
        {step < STEPS.length - 1
          ? <Button variant="primary" onClick={() => setStep((s) => s + 1)}>Next: {STEPS[step + 1]}</Button>
          : <Button variant="primary" onClick={save}>Save draft</Button>}
      </div>
    </Page>
  )
}

function checkCampaign(c, state) {
  const p = []
  if (!c.name.trim()) p.push('Give the campaign a name.')
  const a = c.audience
  if (a.source === 'lender_leads' && !a.grades.length) p.push('Pick at least one lead grade.')
  if (a.source === 'list' && !state.lists.some((l) => l.id === a.listId)) p.push('Pick a contact list.')
  if (!c.steps.length) p.push('Add at least one email.')
  c.steps.forEach((s, i) => { if (!s.subject.trim() || !s.body.trim()) p.push(`Email ${i + 1} needs a subject and a body.`) })
  if (!c.schedule.days.length) p.push('Pick at least one sending day.')
  if (c.schedule.start >= c.schedule.end) p.push('The sending window must end after it starts.')
  return p
}

// ---------- 1. audience ----------

function AudienceStep({ c, set, state }) {
  const a = c.audience
  const setA = (patch) => set({ audience: { ...a, ...patch } })
  const list = state.lists.find((l) => l.id === a.listId)
  const valid = list ? list.contacts.filter((x) => x.mv === 'valid').length : 0

  return (
    <Card title="1. Audience" note="Who gets this campaign">
      <div className="space-y-5">
        <Choice value={a.source} onChange={(source) => setA({ source })}
          options={[['lender_leads', 'Lender leads', 'Leads saved by Lender runs in Lead Gen'], ['list', 'A contact list', 'A list from Lists and verification']]} />

        {a.source === 'lender_leads' ? (
          <div className="space-y-3">
            <div className="grid gap-2 sm:grid-cols-3">
              {GRADES.map(([g, label, hint]) => {
                const on = a.grades.includes(g)
                return (
                  <button key={g} type="button" aria-pressed={on} onClick={() => setA({ grades: on ? a.grades.filter((x) => x !== g) : [...a.grades, g].sort() })}
                    className={`rounded-[14px] border p-3 text-left transition-colors ${on ? 'border-ink bg-selected' : 'border-line bg-card hover:bg-bone'}`}>
                    <div className="flex items-center justify-between">
                      <span className="text-[13px] font-semibold text-ink">{label}</span>
                      {on && <Check size={15} aria-hidden />}
                    </div>
                    <div className="mt-1 font-mono text-[11px] text-muted">— from Lender leads</div>
                    <div className="mt-1 text-[11px] text-secondary">{hint}</div>
                  </button>
                )
              })}
            </div>
            <Toggle on={a.verifiedOnly} onChange={(verifiedOnly) => setA({ verifiedOnly })} label="Only verified emails"
              hint={a.verifiedOnly ? 'Only addresses the mail server confirmed, and MillionVerifier marks valid.' : 'Not recommended: unverified addresses bounce and hurt the domain.'} />
            <p className="text-[11px] text-muted">Counts appear here once campaigns are connected to Lender leads.</p>
          </div>
        ) : state.lists.length === 0 ? (
          <p className="text-[13px] text-secondary">No lists yet. Import one on the Lists and verification page.</p>
        ) : (
          <div className="space-y-2">
            <Field label="Contact list">
              <select value={a.listId || ''} onChange={(e) => setA({ listId: e.target.value || null })} className={inputClass}>
                <option value="">Choose a list</option>
                {state.lists.map((l) => <option key={l.id} value={l.id}>{l.name} ({num(l.contacts.length)} contacts)</option>)}
              </select>
            </Field>
            {list && <p className="text-[12px] text-secondary">{num(valid)} of {num(list.contacts.length)} contacts are marked valid by MillionVerifier; only those are used.</p>}
          </div>
        )}
        <p className="text-[12px] text-secondary">Addresses on the suppression list ({num(state.suppression.length)}) are always left out.</p>
      </div>
    </Card>
  )
}

// ---------- 2. emails ----------

function EmailsStep({ c, set }) {
  const setStepAt = (i, patch) => set({ steps: c.steps.map((s, j) => (j === i ? { ...s, ...patch } : s)) })
  const insert = (i, v) => {
    // Insert at the cursor of the field that had focus (the chips keep focus), else at the end of the body.
    const el = document.activeElement
    if (el?.dataset?.step === String(i)) {
      const field = el.dataset.field
      const text = c.steps[i][field]
      const at = el.selectionStart ?? text.length
      setStepAt(i, { [field]: text.slice(0, at) + v + text.slice(el.selectionEnd ?? at) })
      requestAnimationFrame(() => { el.focus(); el.setSelectionRange(at + v.length, at + v.length) })
    } else {
      setStepAt(i, { body: c.steps[i].body + v })
    }
  }

  return (
    <Card title="2. Emails" note="The first email, then follow-ups if there is no reply">
      <div className="space-y-5">
        {c.steps.map((s, i) => (
          <div key={s.id} className="rounded-[14px] border border-line p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <span className="text-[13px] font-bold text-ink">Email {i + 1}</span>
              <div className="flex items-center gap-2">
                {i === 0 ? <span className="text-[12px] text-muted">Sent first</span> : (
                  <label className="flex items-center gap-2 text-[12px] text-ink/70">
                    Wait
                    <input type="number" min={1} max={30} value={s.waitDays} onChange={(e) => setStepAt(i, { waitDays: Math.max(1, Number(e.target.value) || 1) })}
                      className="w-16 rounded-input border border-ink/20 px-2 py-1 font-mono text-[12px]" />
                    days after email {i}
                  </label>
                )}
                {c.steps.length > 1 && (
                  <button type="button" aria-label={`Remove email ${i + 1}`} onClick={() => set({ steps: c.steps.filter((x) => x.id !== s.id) })}
                    className="flex h-8 w-8 items-center justify-center rounded-pill text-ink/50 hover:bg-bad-bg hover:text-bad">
                    <Trash2 size={14} />
                  </button>
                )}
              </div>
            </div>
            <div className="grid gap-4 lg:grid-cols-2">
              <div className="space-y-3">
                <input data-step={i} data-field="subject" value={s.subject} onChange={(e) => setStepAt(i, { subject: e.target.value })}
                  className={inputClass} placeholder={i === 0 ? 'Subject, for example: Quick question, {first_name}' : 'Subject (start with Re: to stay in the same thread)'} aria-label={`Email ${i + 1} subject`} />
                <textarea data-step={i} data-field="body" rows={8} value={s.body} onChange={(e) => setStepAt(i, { body: e.target.value })}
                  className={inputClass} placeholder="Hi {first_name}," aria-label={`Email ${i + 1} body`} />
                <div className="flex flex-wrap gap-1.5">
                  {VARIABLES.map((v) => (
                    <button key={v} type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => insert(i, v)}
                      className="rounded-pill border border-line bg-bone px-2.5 py-1 font-mono text-[11px] text-body hover:bg-ink/5">{v}</button>
                  ))}
                </div>
              </div>
              <div className="rounded-[14px] bg-bone p-4">
                <div className="font-mono text-[10px] uppercase tracking-label text-ink/40">Preview for {SAMPLE_LEAD.first_name} at {SAMPLE_LEAD.company}</div>
                <div className="mt-2 text-[13px] font-semibold text-ink">{fillVars(s.subject) || <span className="font-normal text-muted">No subject yet</span>}</div>
                <p className="mt-2 whitespace-pre-wrap text-[13px] text-body">{fillVars(s.body) || <span className="text-muted">No body yet</span>}</p>
              </div>
            </div>
          </div>
        ))}
        {c.steps.length < 6 && (
          <Button onClick={() => set({ steps: [...c.steps, blankStep(4)] })}><Plus size={14} aria-hidden /> Add follow-up</Button>
        )}
      </div>
    </Card>
  )
}

// ---------- 3. schedule ----------

function ScheduleStep({ c, set }) {
  const sch = c.schedule
  const setS = (patch) => set({ schedule: { ...sch, ...patch } })
  return (
    <Card title="3. Schedule" note="When emails go out">
      <div className="space-y-5">
        <div>
          <span className="mb-1.5 block text-[12px] font-medium text-ink/70">Sending days</span>
          <div className="flex flex-wrap gap-1.5">
            {DAYS.map(([d, label]) => {
              const on = sch.days.includes(d)
              return (
                <button key={d} type="button" aria-pressed={on} onClick={() => setS({ days: on ? sch.days.filter((x) => x !== d) : DAYS.map(([k]) => k).filter((k) => k === d || sch.days.includes(k)) })}
                  className={`rounded-pill border px-3.5 py-1.5 text-[13px] font-medium transition-colors ${on ? 'border-ink bg-ink text-white' : 'border-line bg-card text-body hover:bg-ink/5'}`}>{label}</button>
              )
            })}
          </div>
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="From"><input type="time" value={sch.start} onChange={(e) => setS({ start: e.target.value })} className={`${inputClass} font-mono`} /></Field>
          <Field label="Until"><input type="time" value={sch.end} onChange={(e) => setS({ end: e.target.value })} className={`${inputClass} font-mono`} /></Field>
          <Field label="If a lead's time zone is unknown">
            <select value={sch.fallbackTz} onChange={(e) => setS({ fallbackTz: e.target.value })} className={inputClass}>
              {TIME_ZONES.map((t) => <option key={t}>{t}</option>)}
            </select>
          </Field>
        </div>
        <p className="text-[12px] text-secondary">Times are in each lead's own time zone, worked out from their state or city. Emails are spread across the window, not sent at once.</p>
      </div>
    </Card>
  )
}

// ---------- 4. sending rules ----------

function RulesStep({ state }) {
  const r = state.rules
  const s = summarize(state)
  const active = s.connected + s.warming
  const lines = [
    `${num(active)} active inbox${active === 1 ? '' : 'es'} ${r.rotation ? 'take turns' : 'send'}; together they can send ${num(s.capacity)} emails a day right now.`,
    `Each inbox sends ${r.startMin}-${r.startMax} a day at first, then up to ${r.rampMin}-${r.rampMax}.`,
    `At least ${r.minutesBetweenSends} minutes between two emails from the same inbox.`,
    r.stopAfterBounce && 'An address is never emailed again after its first bounce.',
    r.verifyBeforeSend && `Every list is checked with MillionVerifier first${r.onlyValid ? '; only valid addresses are sent to' : ''}.`,
    `${num(state.suppression.length)} addresses on the suppression list are always left out.`,
    'A reply stops the sequence for that lead.',
    `Any domain above ${r.spamPausePct}% spam is paused, with its inboxes.`,
    r.warmupAlwaysOn && `Warm-up stays on in ${r.warmupPlan} while sending.`,
  ].filter(Boolean)
  return (
    <Card title="4. Sending rules" note="From Deliverability and rules; they apply to every campaign">
      <ul className="space-y-2">
        {lines.map((l) => (
          <li key={l} className="flex gap-2 text-[13px] text-body"><Check size={15} className="mt-0.5 shrink-0 text-ok" aria-hidden />{l}</li>
        ))}
      </ul>
      {s.capacity === 0 && <p className="mt-4 text-[12px] text-warn">No inbox can send yet. Fix sign-in or resume an inbox on the Inboxes page.</p>}
    </Card>
  )
}

// ---------- 5. review ----------

function ReviewStep({ c, state, problems }) {
  const days = DAYS.filter(([d]) => c.schedule.days.includes(d)).map(([, l]) => l).join(', ') || 'none'
  const totalDays = c.steps.reduce((s, x, i) => s + (i ? Number(x.waitDays) || 0 : 0), 0)
  const rows = [
    ['Name', c.name || 'Untitled campaign'],
    ['Audience', audienceText(c, state.lists)],
    ['Emails', `${c.steps.length} (${c.steps.length > 1 ? `the last one ${totalDays} days after the first` : 'no follow-ups'})`],
    ['Schedule', `${days}, ${c.schedule.start}-${c.schedule.end} in the lead's time zone (fallback ${c.schedule.fallbackTz})`],
    ['Status', 'Draft'],
  ]
  return (
    <Card title="5. Review">
      <dl className="divide-y divide-line">
        {rows.map(([k, v]) => (
          <div key={k} className="grid gap-1 py-2.5 sm:grid-cols-[140px_1fr]">
            <dt className="text-[12px] font-medium text-muted">{k}</dt>
            <dd className="text-[13px] text-ink">{v}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-4">
        {problems.length ? (
          <ul className="space-y-1 rounded-[14px] bg-warn-bg px-4 py-3 text-[12px] text-warn">
            {problems.map((p) => <li key={p}>{p}</li>)}
          </ul>
        ) : (
          <p className="rounded-[14px] bg-ok-bg px-4 py-3 text-[12px] text-ok">Ready. Save the draft; it can be launched once the sending engine is connected.</p>
        )}
      </div>
    </Card>
  )
}
