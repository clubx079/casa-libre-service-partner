import { useState } from 'react'
import { Inbox, Plus } from 'lucide-react'
import { Button, Empty, Field, Modal, Page, inputClass } from '../../ui.jsx'
import { dateTime, num } from '../../format.js'
import { RAMP, TARGET, isProtectedDomain } from './seed.js'
import { newId, dropItem, patchItem } from './store.js'
import { Choice, EngineNotice, InboxStatus, TableCard, WarmupStatus } from './shared.jsx'
import { cellClass, domainFromEmail, INBOX_STATUSES, isEmail, rampLabel, removeClass, rowClass, summarize, WARMUP_STATES } from './model.js'

export default function Inboxes({ state, update }) {
  const [editing, setEditing] = useState(null) // inbox, or {} for a new one
  const s = summarize(state)
  const { inboxes, rules } = state

  const save = (inbox) => {
    update((st) => {
      const exists = st.inboxes.some((i) => i.id === inbox.id)
      const inboxesNext = exists ? patchItem(st.inboxes, inbox.id, inbox) : [...st.inboxes, inbox]
      // A new domain shows up on the Domains page with unknown DNS until checked.
      const domains = st.domains.some((d) => d.name === inbox.domain) ? st.domains : [...st.domains, {
        id: newId('dom'), name: inbox.domain, spf: 'unknown', dkim: 'unknown', dmarc: 'unknown',
        spamRate: null, status: 'active', note: '', createdAt: new Date().toISOString(),
      }]
      return { ...st, inboxes: inboxesNext, domains }
    })
    setEditing(null)
  }
  const pause = (i) => update((st) => ({ ...st, inboxes: patchItem(st.inboxes, i.id, { status: 'paused', resumeTo: i.status }) }))
  const resume = (i) => update((st) => ({ ...st, inboxes: patchItem(st.inboxes, i.id, { status: i.resumeTo && i.resumeTo !== 'paused' ? i.resumeTo : 'connected', resumeTo: null, pausedByDomain: false }) }))
  const remove = (i) => {
    if (!confirm(`Remove ${i.email} from this list? This only removes it here; the Google Workspace account is not touched.`)) return
    update((st) => ({ ...st, inboxes: dropItem(st.inboxes, i.id) }))
  }

  return (
    <Page title="Inboxes" subtitle={`Google Workspace inboxes that send. Inboxes take turns; each follows the ramp up to ${rules.rampMax} a day.`}
      actions={<Button variant="primary" onClick={() => setEditing({})}><Plus size={15} aria-hidden /> Add inbox</Button>}>
      <EngineNotice>Inboxes are listed and tracked here. Sent and bounce counts fill in once the sending engine is connected.</EngineNotice>

      <TableCard minWidth={1080}
        head={['Inbox', 'Domain', 'Provider', 'Status', 'Warm-up', ['Daily limit', true], ['Sent today', true], ['Bounces', true], 'Last checked', ['Actions', true]]}
        empty={inboxes.length === 0 && (
          <Empty icon={Inbox} title="No inboxes yet" hint={`Add the Google Workspace inboxes you own: ${TARGET.inboxesPerDomain} per outreach domain.`}
            action={<Button variant="primary" onClick={() => setEditing({})}>Add inbox</Button>} />
        )}>
        {inboxes.map((i) => (
          <tr key={i.id} className={rowClass}>
            <td className={`${cellClass} max-w-[320px]`}>
              <div className="font-mono text-[12px] font-medium text-ink">{i.email}</div>
              {i.note && <div className="mt-0.5 text-[11px] text-warn">{i.note}</div>}
            </td>
            <td className={`${cellClass} font-mono text-xs text-body`}>{i.domain}</td>
            <td className={`${cellClass} text-[12px] text-body`}>{i.provider}</td>
            <td className={cellClass}><InboxStatus status={i.status} /></td>
            <td className={cellClass}><WarmupStatus state={i.warmup} /></td>
            <td className={`${cellClass} text-right`}>
              <div className="font-mono text-xs">{num(i.dailyLimit)}</div>
              <div className="text-[11px] text-muted">{rampLabel(i.rampStage)}</div>
            </td>
            <td className={`${cellClass} text-right font-mono text-xs`}>{num(i.sentToday)}</td>
            <td className={`${cellClass} text-right font-mono text-xs`}>{num(i.bounces)}</td>
            <td className={`${cellClass} font-mono text-xs text-body`}>{i.lastChecked ? dateTime(i.lastChecked) : 'Never'}</td>
            <td className={cellClass}>
              <div className="flex justify-end gap-1.5">
                <Button variant="small" onClick={() => setEditing(i)}>Edit</Button>
                {i.status === 'paused'
                  ? <Button variant="small" onClick={() => resume(i)}>Resume</Button>
                  : <Button variant="small" onClick={() => pause(i)}>Pause</Button>}
                <Button variant="small" className={removeClass} onClick={() => remove(i)}>Remove</Button>
              </div>
            </td>
          </tr>
        ))}
      </TableCard>
      <p className="text-[10px] text-muted">
        {num(s.total)} inboxes · {num(s.capacity)} emails a day across active inboxes · paused and sign-in-needed inboxes do not send
      </p>

      {editing && <InboxForm inbox={editing} rules={rules} inboxes={inboxes} onSave={save} onClose={() => setEditing(null)} />}
    </Page>
  )
}

function InboxForm({ inbox, rules, inboxes, onSave, onClose }) {
  const isNew = !inbox.id
  const [f, setF] = useState(() => ({
    email: '', provider: 'Google Workspace', status: 'connected', warmup: 'pending', rampStage: 'week1',
    dailyLimit: RAMP[0].limit, note: '', lastChecked: null, sentToday: 0, bounces: 0, ...inbox,
  }))
  const [error, setError] = useState(null)
  const set = (patch) => setF((x) => ({ ...x, ...patch }))

  const submit = (e) => {
    e.preventDefault()
    const email = f.email.trim().toLowerCase()
    const domain = domainFromEmail(email)
    const limit = Number(f.dailyLimit)
    if (!isEmail(email)) return setError('Enter a full email address.')
    if (isProtectedDomain(domain)) return setError("Outreach inboxes must never use a Casa-Libre domain. Use one of the separate outreach domains.")
    if (inboxes.some((i) => i.email === email && i.id !== inbox.id)) return setError('This inbox is already listed.')
    if (!(limit > 0)) return setError('The daily limit must be at least 1.')
    if (limit > rules.rampMax) return setError(`The daily limit can't go above ${rules.rampMax}, the most an inbox may send in a day (see Deliverability and rules).`)
    onSave({ ...f, id: inbox.id || newId('inb'), email, domain, dailyLimit: limit, createdAt: inbox.createdAt || new Date().toISOString() })
  }

  return (
    <Modal title={isNew ? 'Add inbox' : 'Edit inbox'} subtitle="A Google Workspace mailbox on one of our outreach domains." onClose={onClose} wide>
      <form onSubmit={submit} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Email address">
            <input type="email" required value={f.email} onChange={(e) => set({ email: e.target.value })} className={`${inputClass} font-mono`} placeholder="name@outreachdomain.com" autoFocus={isNew} />
          </Field>
          <Field label="Provider">
            <select value={f.provider} onChange={(e) => set({ provider: e.target.value })} className={inputClass}>
              <option>Google Workspace</option>
            </select>
          </Field>
        </div>
        <div>
          <span className="mb-1.5 block text-[12px] font-medium text-ink/70">Status</span>
          <Choice options={INBOX_STATUSES} value={f.status} onChange={(status) => set({ status })} />
        </div>
        <div>
          <span className="mb-1.5 block text-[12px] font-medium text-ink/70">Instantly warm-up</span>
          <Choice options={WARMUP_STATES} value={f.warmup} onChange={(warmup) => set({ warmup })} />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Ramp stage" hint="Picking a stage sets its suggested daily limit.">
            <select value={f.rampStage} className={inputClass}
              onChange={(e) => { const r = RAMP.find((x) => x.stage === e.target.value); set({ rampStage: r.stage, dailyLimit: Math.min(r.limit, rules.rampMax) }) }}>
              {RAMP.map((r) => <option key={r.stage} value={r.stage}>{r.label} ({Math.min(r.limit, rules.rampMax)} a day)</option>)}
            </select>
          </Field>
          <Field label="Daily limit" hint={`Start at ${rules.startMin}-${rules.startMax}; never above ${rules.rampMax}.`}>
            <input type="number" min={1} max={rules.rampMax} value={f.dailyLimit} onChange={(e) => set({ dailyLimit: e.target.value })} className={`${inputClass} font-mono`} />
          </Field>
        </div>
        <Field label="Note (optional)" hint="Anything blocking this inbox, for example a sign-in or admin step.">
          <textarea rows={2} value={f.note} onChange={(e) => set({ note: e.target.value })} className={inputClass} />
        </Field>
        <label className="flex items-center gap-2 text-[12px] text-ink/70">
          <input type="checkbox" checked={!!f.lastChecked}
            onChange={(e) => set({ lastChecked: e.target.checked ? new Date().toISOString() : null })} />
          Checked by hand {f.lastChecked ? `(${dateTime(f.lastChecked)})` : ''}
        </label>
        {error && <p role="alert" className="text-[12.5px] text-err">{error}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit">{isNew ? 'Add inbox' : 'Save'}</Button>
        </div>
      </form>
    </Modal>
  )
}
