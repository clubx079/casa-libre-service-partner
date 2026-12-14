import { useState } from 'react'
import { Forward, Plus } from 'lucide-react'
import { Badge, Button, Card, Empty, Field, Modal, inputClass } from '../../ui.jsx'
import { dateTime } from '../../format.js'
import { dropItem, newId } from './store.js'
import { Choice, EngineNotice, TableCard, Toggle } from './shared.jsx'
import { cellClass, removeClass, rowClass } from './model.js'

// Reply forwarding (Deliverability and rules page). A rule = some inboxes + one or more addresses. When a lead
// replies to a campaign email sent from one of those inboxes, the reply is forwarded to the rule's addresses
// (warm-up emails never). Rules are kept in this browser (store.js) like the other rules on this page until
// the sending engine runs them on the server.

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const splitEmails = (s) => String(s || '').split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean)

const CONNECTIONS = [
  ['relay', 'Google Workspace relay', 'smtp-relay.gmail.com, no password. Needs the relay turned on in Google Admin for our server IP 194.238.29.87.'],
  ['smtp', 'SMTP login', 'Any SMTP account, for example one inbox with a Google app password.'],
  ['resend', 'Resend', 'A Resend API key and a from address on a domain verified in Resend.'],
]

export default function ReplyForwarding({ state, update, live, canEdit = true }) {
  const fw = state.replyForwarding || { rules: [], connection: { type: '' } }
  const accounts = live?.data?.accounts || []
  const [editing, setEditing] = useState(null) // rule or {} for a new one
  const save = (patch) => update((st) => ({ ...st, replyForwarding: { ...(st.replyForwarding || { rules: [], connection: { type: '' } }), ...patch } }))

  const saveRule = (rule) => {
    const rules = fw.rules.some((r) => r.id === rule.id) ? fw.rules.map((r) => (r.id === rule.id ? rule : r)) : [...fw.rules, rule]
    save({ rules })
    setEditing(null)
  }
  const removeRule = (r) => {
    if (!confirm(`Delete the forwarding rule "${r.name}"?`)) return
    save({ rules: dropItem(fw.rules, r.id) })
  }
  const toggleRule = (r, enabled) => save({ rules: fw.rules.map((x) => (x.id === r.id ? { ...x, enabled, updatedAt: new Date().toISOString() } : x)) })

  // Which inboxes are covered, and by how many rules.
  const covered = new Map()
  for (const r of fw.rules.filter((x) => x.enabled)) for (const i of r.inboxes) covered.set(i, (covered.get(i) || 0) + 1)
  const uncovered = accounts.filter((a) => !covered.has(a.email))

  return (
    <Card title="Reply forwarding" note="When a lead replies to a campaign email, the reply is sent on to the people you pick"
      action={canEdit && <Button variant="small" onClick={() => setEditing({})}><Plus size={13} aria-hidden /> Add rule</Button>}>
      <div className="space-y-5">
        <EngineNotice>Rules are saved in this browser for this workspace. Forwarding starts once the sending engine and a sending connection are connected; until then nothing is forwarded.</EngineNotice>

        <TableCard minWidth={860} head={['Rule', 'Inboxes', 'Forward to', 'Status', 'Updated', ['Actions', true]]}
          empty={!fw.rules.length && (
            <Empty icon={Forward} title="No forwarding rules yet" hint="Pick one or more inboxes and the addresses that should get their replies. Add as many rules as you need."
              action={canEdit && <Button variant="primary" onClick={() => setEditing({})}>Add rule</Button>} />
          )}>
          {fw.rules.map((r) => (
            <tr key={r.id} className={rowClass}>
              <td className={cellClass}><span className="text-[13px] font-medium text-ink">{r.name}</span></td>
              <td className={cellClass}>
                <div className="flex max-w-[320px] flex-wrap gap-1">
                  {r.inboxes.map((i) => <span key={i} className="rounded-pill bg-bone px-2 py-0.5 font-mono text-[11px] text-body">{i}</span>)}
                </div>
              </td>
              <td className={`${cellClass} font-mono text-xs text-body`}>{r.forwardTo.join(', ')}</td>
              <td className={cellClass}>
                {canEdit
                  ? <Toggle on={r.enabled} onChange={(on) => toggleRule(r, on)} label={r.enabled ? 'On' : 'Off'} />
                  : <Badge tone={r.enabled ? 'ok' : 'neutral'}>{r.enabled ? 'On' : 'Off'}</Badge>}
              </td>
              <td className={`${cellClass} font-mono text-xs text-body`}>{dateTime(r.updatedAt || r.createdAt)}</td>
              <td className={cellClass}>
                {canEdit && (
                  <div className="flex justify-end gap-1.5">
                    <Button variant="small" onClick={() => setEditing(r)}>Edit</Button>
                    <Button variant="small" className={removeClass} onClick={() => removeRule(r)}>Delete</Button>
                  </div>
                )}
              </td>
            </tr>
          ))}
        </TableCard>

        {accounts.length > 0 && fw.rules.length > 0 && (
          <p className="text-[12px] text-body">
            {uncovered.length
              ? <>Replies to <span className="font-mono">{uncovered.map((a) => a.email).join(', ')}</span> are not forwarded (no rule that is on).</>
              : 'Every inbox has a forwarding rule that is on.'}
            {[...covered.values()].some((n) => n > 1) && ' Inboxes in more than one rule send their replies to every rule.'}
          </p>
        )}

        <Connection fw={fw} save={save} canEdit={canEdit} />
      </div>

      {editing && <RuleEditor rule={editing} accounts={accounts} onSave={saveRule} onClose={() => setEditing(null)} />}
    </Card>
  )
}

function RuleEditor({ rule, accounts, onSave, onClose }) {
  const [name, setName] = useState(rule.name || '')
  const [inboxes, setInboxes] = useState(rule.inboxes || [])
  const [to, setTo] = useState((rule.forwardTo || []).join(', '))
  const [enabled, setEnabled] = useState(rule.enabled ?? true)
  const emails = splitEmails(to)
  const bad = emails.filter((e) => !EMAIL.test(e))
  const known = accounts.map((a) => a.email)
  const all = [...new Set([...known, ...inboxes])]
  const problems = []
  if (!inboxes.length) problems.push('Pick at least one inbox.')
  if (!emails.length) problems.push('Add at least one address to forward to.')
  if (bad.length) problems.push(`Not an email address: ${bad.join(', ')}`)
  const flip = (e) => setInboxes((cur) => (cur.includes(e) ? cur.filter((x) => x !== e) : [...cur, e]))
  const submit = () => {
    const now = new Date().toISOString()
    onSave({ id: rule.id || newId('fwd'), name: name.trim() || `Replies from ${inboxes.length} inbox${inboxes.length === 1 ? '' : 'es'}`, inboxes, forwardTo: [...new Set(emails)], enabled, createdAt: rule.createdAt || now, updatedAt: now })
  }
  return (
    <Modal title={rule.id ? 'Edit forwarding rule' : 'New forwarding rule'} subtitle="Replies from leads to these inboxes go to the addresses below. Warm-up emails are never forwarded." onClose={onClose}>
      <div className="space-y-4">
        <Field label="Rule name" hint="For example: Sales team, Roland, Paraguay inboxes">
          <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} placeholder="Sales team" />
        </Field>
        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-[12px] font-medium text-ink">Inboxes</span>
            {all.length > 0 && (
              <button type="button" className="text-[12px] text-body underline" onClick={() => setInboxes(inboxes.length === all.length ? [] : all)}>
                {inboxes.length === all.length ? 'Clear' : 'Select all'}
              </button>
            )}
          </div>
          {!all.length && <p className="text-[12px] text-muted">No inboxes connected yet (Inboxes page).</p>}
          <div className="grid gap-1.5 sm:grid-cols-2">
            {all.map((e) => (
              <label key={e} className={`flex cursor-pointer items-center gap-2.5 rounded-[10px] border px-3 py-2 ${inboxes.includes(e) ? 'border-ink bg-ink/5' : 'border-line hover:bg-bone'}`}>
                <input type="checkbox" checked={inboxes.includes(e)} onChange={() => flip(e)} />
                <span className="truncate font-mono text-[12px] text-ink">{e}</span>
              </label>
            ))}
          </div>
        </div>
        <Field label="Forward replies to" hint="One or more addresses, separated by commas or new lines.">
          <textarea className={`${inputClass} min-h-[72px] font-mono`} value={to} onChange={(e) => setTo(e.target.value)} placeholder="omar@airosofts.com, roland@example.com" />
        </Field>
        <Toggle on={enabled} onChange={setEnabled} label="Rule is on" hint="Turn off to stop forwarding without deleting the rule." />
        {problems.length > 0 && <ul className="space-y-0.5 text-[12px] text-warn">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="small" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={submit} disabled={problems.length > 0}>{rule.id ? 'Save rule' : 'Add rule'}</Button>
        </div>
      </div>
    </Modal>
  )
}

// How forwards are sent. Only non-secret fields are kept in the browser; passwords and API keys are entered on
// the server once the sending engine is connected.
function Connection({ fw, save, canEdit }) {
  const c = fw.connection || { type: '' }
  const [form, setForm] = useState(c)
  const set = (patch) => setForm((f) => ({ ...f, ...patch }))
  const dirty = JSON.stringify(form) !== JSON.stringify(c)
  const info = CONNECTIONS.find(([k]) => k === form.type)
  return (
    <div className="rounded-[14px] border border-line p-4">
      <div className="mb-3 flex items-start justify-between gap-3">
        <div>
          <h3 className="text-[13px] font-semibold text-ink">Sending connection</h3>
          <p className="text-[12px] text-body">How forwarded replies are sent. Our own sending system, never Instantly.</p>
        </div>
        <Badge tone="warn">Not connected</Badge>
      </div>
      <Choice options={CONNECTIONS.map(([k, label, hint]) => [k, label, hint])} value={form.type} onChange={(type) => canEdit && set({ type })} />
      {info && <p className="mt-2 text-[12px] text-muted">{info[2]}</p>}
      {form.type === 'smtp' && (
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          <Field label="Host"><input className={inputClass} value={form.host || ''} onChange={(e) => set({ host: e.target.value })} placeholder="smtp.gmail.com" /></Field>
          <Field label="Port"><input className={`${inputClass} font-mono`} value={form.port || ''} onChange={(e) => set({ port: e.target.value })} placeholder="587" /></Field>
          <Field label="User"><input className={inputClass} value={form.user || ''} onChange={(e) => set({ user: e.target.value })} placeholder="gabriela@holacasalibre.com" /></Field>
        </div>
      )}
      {form.type === 'resend' && (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <Field label="From address"><input className={inputClass} value={form.from || ''} onChange={(e) => set({ from: e.target.value })} placeholder="replies@yourdomain.com" /></Field>
        </div>
      )}
      {(form.type === 'smtp' || form.type === 'resend') && (
        <p className="mt-2 text-[11px] text-muted">The {form.type === 'smtp' ? 'password' : 'API key'} is entered on the server when the sending engine is connected; it is never kept in the browser.</p>
      )}
      {canEdit && (
        <div className="mt-3 flex justify-end gap-2">
          <Button variant="small" onClick={() => save({ connection: { ...form, updatedAt: new Date().toISOString() } })} disabled={!dirty || !form.type}>Save connection</Button>
        </div>
      )}
    </div>
  )
}
