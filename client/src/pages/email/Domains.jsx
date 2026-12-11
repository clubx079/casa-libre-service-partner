import { useState } from 'react'
import { Globe, Plus } from 'lucide-react'
import { Badge, Button, Card, Empty, Field, Modal, Page, inputClass } from '../../ui.jsx'
import { num } from '../../format.js'
import { TARGET, isProtectedDomain } from './seed.js'
import { dropItem, newId, patchItem } from './store.js'
import { DnsStatus, EngineNotice, Progress, TableCard } from './shared.jsx'
import { cellClass, DNS_STATES, pauseDomain, pctText, removeClass, resumeDomain, rowClass } from './model.js'


export default function Domains({ state, update }) {
  const [editing, setEditing] = useState(null)
  const { domains, inboxes, rules } = state
  const perDomain = (name) => inboxes.filter((i) => i.domain === name).length

  const cycle = (d, key) => {
    const next = DNS_STATES[(DNS_STATES.indexOf(d[key]) + 1) % DNS_STATES.length]
    update((st) => ({ ...st, domains: patchItem(st.domains, d.id, { [key]: next }) }))
  }
  const save = (d) => {
    update((st) => ({ ...st, domains: st.domains.some((x) => x.id === d.id) ? patchItem(st.domains, d.id, d) : [...st.domains, d] }))
    setEditing(null)
  }
  const remove = (d) => {
    const n = perDomain(d.name)
    if (!confirm(`Remove ${d.name}?${n ? ` Its ${n} inbox${n === 1 ? '' : 'es'} stay on the Inboxes page.` : ''}`)) return
    update((st) => ({ ...st, domains: dropItem(st.domains, d.id) }))
  }

  return (
    <Page title="Domains" subtitle="Separate outreach domains we buy and own. SPF, DKIM and DMARC must be set on every one."
      actions={<Button variant="primary" onClick={() => setEditing({})}><Plus size={15} aria-hidden /> Add domain</Button>}>
      <EngineNotice>DNS records are not checked automatically yet: click SPF, DKIM or DMARC to set what you saw in the DNS settings.</EngineNotice>

      <Card title="Target setup" note={`${TARGET.domains} outreach domains x ${TARGET.inboxesPerDomain} inboxes`}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Progress label="Outreach domains" value={domains.length} max={TARGET.domains} />
          <Progress label="Inboxes" value={inboxes.length} max={TARGET.domains * TARGET.inboxesPerDomain} />
        </div>
        <p className="mt-3 text-[12px] text-secondary">
          Outreach domains must never be Casa-Libre's main domains. If an outreach domain gets a bad reputation, the main site
          and its email are not affected.
        </p>
      </Card>

      <TableCard minWidth={920}
        head={['Domain', 'SPF', 'DKIM', 'DMARC', ['Inboxes', true], ['Spam rate', true], 'Status', ['Actions', true]]}
        empty={domains.length === 0 && (
          <Empty icon={Globe} title="No outreach domains yet" hint={`Add the ${TARGET.domains} domains bought for outreach.`}
            action={<Button variant="primary" onClick={() => setEditing({})}>Add domain</Button>} />
        )}>
        {domains.map((d) => {
          const n = perDomain(d.name)
          const over = d.spamRate != null && Number(d.spamRate) > rules.spamPausePct
          return (
            <tr key={d.id} className={rowClass}>
              <td className={cellClass}>
                <div className="font-mono text-[12px] font-medium text-ink">{d.name}</div>
                {d.note && <div className="text-[11px] text-muted">{d.note}</div>}
              </td>
              {['spf', 'dkim', 'dmarc'].map((k) => (
                <td key={k} className={cellClass}>
                  <button type="button" onClick={() => cycle(d, k)} title="Click to change: unknown, OK, missing">
                    <DnsStatus state={d[k]} />
                  </button>
                </td>
              ))}
              <td className={`${cellClass} text-right font-mono text-xs`}>
                <span className={n < TARGET.inboxesPerDomain ? 'text-warn' : ''}>{n}</span> <span className="text-muted">/ {TARGET.inboxesPerDomain}</span>
              </td>
              <td className={`${cellClass} text-right font-mono text-xs ${over ? 'font-semibold text-bad' : ''}`}>
                {pctText(d.spamRate)}
                {d.spamCheckedOn && <div className="text-[10px] font-normal text-muted">{d.spamCheckedOn}</div>}
              </td>
              <td className={cellClass}>
                <Badge tone={d.status === 'paused' ? 'warn' : 'ok'}>{d.status === 'paused' ? 'Paused' : 'Active'}</Badge>
              </td>
              <td className={cellClass}>
                <div className="flex justify-end gap-1.5">
                  <Button variant="small" onClick={() => setEditing(d)}>Edit</Button>
                  {d.status === 'paused'
                    ? <Button variant="small" onClick={() => update((st) => resumeDomain(st, d.name))}>Resume</Button>
                    : <Button variant="small" onClick={() => update((st) => pauseDomain(st, d.name))} title="Also pauses its inboxes">Pause</Button>}
                  <Button variant="small" className={removeClass} onClick={() => remove(d)}>Remove</Button>
                </div>
              </td>
            </tr>
          )
        })}
      </TableCard>
      <p className="text-[10px] text-muted">
        {num(domains.length)} domains · pausing a domain also pauses its inboxes · a domain above {rules.spamPausePct}% spam is paused
      </p>

      {editing && <DomainForm domain={editing} domains={domains} onSave={save} onClose={() => setEditing(null)} />}
    </Page>
  )
}

function DomainForm({ domain, domains, onSave, onClose }) {
  const isNew = !domain.id
  const [name, setName] = useState(domain.name || '')
  const [spamRate, setSpamRate] = useState(domain.spamRate ?? '')
  const [note, setNote] = useState(domain.note || '')
  const [error, setError] = useState(null)

  const submit = (e) => {
    e.preventDefault()
    const n = name.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '')
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(n)) return setError('Enter a domain like outreachdomain.com.')
    if (isProtectedDomain(n)) return setError("This is a Casa-Libre domain. Outreach domains must never be Casa-Libre's main domains.")
    if (domains.some((d) => d.name === n && d.id !== domain.id)) return setError('This domain is already listed.')
    const rate = spamRate === '' ? null : Number(spamRate)
    if (rate != null && (Number.isNaN(rate) || rate < 0)) return setError('Spam rate is a percentage, for example 0.05.')
    onSave({
      spf: 'unknown', dkim: 'unknown', dmarc: 'unknown', status: 'active', createdAt: new Date().toISOString(),
      ...domain, id: domain.id || newId('dom'), name: n, spamRate: rate, note: note.trim(),
    })
  }

  return (
    <Modal title={isNew ? 'Add outreach domain' : 'Edit domain'} subtitle="Never a Casa-Libre domain." onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <Field label="Domain">
          <input required value={name} onChange={(e) => setName(e.target.value)} className={`${inputClass} font-mono`} placeholder="outreachdomain.com" autoFocus={isNew} disabled={!isNew} />
        </Field>
        <Field label="Spam rate (%)" hint="From Google Postmaster Tools. Leave empty if there is no data yet.">
          <input type="number" step="0.01" min="0" value={spamRate} onChange={(e) => setSpamRate(e.target.value)} className={`${inputClass} font-mono`} placeholder="0.00" />
        </Field>
        <Field label="Note (optional)">
          <input value={note} onChange={(e) => setNote(e.target.value)} className={inputClass} placeholder="Registrar, purchase date, anything useful" />
        </Field>
        {error && <p role="alert" className="text-[12.5px] text-err">{error}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit">{isNew ? 'Add domain' : 'Save'}</Button>
        </div>
      </form>
    </Modal>
  )
}
