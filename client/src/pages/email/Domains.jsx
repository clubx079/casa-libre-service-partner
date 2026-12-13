import { useEffect, useState } from 'react'
import { Globe, Plus, RefreshCw } from 'lucide-react'
import { Badge, Button, Card, Empty, Field, Modal, Page, inputClass } from '../../ui.jsx'
import { dateTime, num } from '../../format.js'
import { TARGET, isProtectedDomain } from './seed.js'
import { dropItem, newId, patchItem } from './store.js'
import { DnsStatus, Progress, TableCard } from './shared.jsx'
import { HealthRing } from './instantly.jsx'
import { cellClass, DNS_STATES, pauseDomain, pctText, removeClass, resumeDomain, rowClass } from './model.js'


export default function Domains({ state, update, api, canEdit, live }) {
  const [editing, setEditing] = useState(null)
  const { domains, rules } = state
  // Inboxes per domain come live from Instantly.
  const accounts = live?.data?.accounts || []
  const perDomain = (name) => accounts.filter((a) => a.domain === name).length
  const warmingOn = (name) => accounts.filter((a) => a.domain === name && a.warmup.on).length
  const healthOf = (name) => live?.data?.summary?.byDomain?.[name] || null

  // DNS (MX / SPF / DKIM / DMARC) checked live by Instantly, cached 15 minutes on our server.
  const [vitals, setVitals] = useState(null)
  const [checking, setChecking] = useState(false)
  const [dnsError, setDnsError] = useState(null)
  const [busy, setBusy] = useState(null)
  const checkDns = async (force) => {
    if (!api?.instantlyVitals) return
    setChecking(true); setDnsError(null)
    try { setVitals(await api.instantlyVitals(force)) } catch (e) { setDnsError(e.message) } finally { setChecking(false) }
  }
  const configured = Boolean(live?.data?.configured)
  useEffect(() => { if (configured && accounts.length && !vitals) checkDns(false) }, [configured, accounts.length]) // eslint-disable-line react-hooks/exhaustive-deps
  const dnsOf = (name) => vitals?.domains?.[name] || null

  // Pausing a domain also pauses its inboxes in Instantly (warm-up stops); resuming resumes them.
  const pauseLive = async (name, pause) => {
    const list = accounts.filter((a) => a.domain === name && (pause ? a.status.code !== 2 : a.status.code === 2))
    if (!list.length || !canEdit) return true
    if (!confirm(`${pause ? 'Pause' : 'Resume'} these inboxes in Instantly too?\n${list.map((a) => a.email).join('\n')}`)) return false
    setBusy(name)
    try {
      for (const a of list) await api.instantlyAction(a.email, pause ? 'pause' : 'resume')
      await live.reload(true)
      return true
    } catch (e) { setDnsError(e.message); return false } finally { setBusy(null) }
  }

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

      <Card title="Target setup" note={`${TARGET.domains} outreach domains x ${TARGET.inboxesPerDomain} inboxes`}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Progress label="Outreach domains" value={domains.length} max={TARGET.domains} />
          <Progress label="Inboxes" value={accounts.length} max={TARGET.domains * TARGET.inboxesPerDomain} />
        </div>
        <p className="mt-3 text-[12px] text-secondary">
          Outreach domains must never be Casa-Libre's main domains. If an outreach domain gets a bad reputation, the main site
          and its email are not affected.
        </p>
      </Card>

      {configured && (
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted">
          <span>{vitals?.checkedAt ? `DNS checked by Instantly ${dateTime(vitals.checkedAt)}` : checking ? 'Checking DNS with Instantly…' : 'DNS not checked yet'}</span>
          <Button variant="small" loading={checking} onClick={() => checkDns(true)}><RefreshCw size={12} aria-hidden /> Check DNS now</Button>
          {dnsError && <span role="alert" className="text-bad">{dnsError}</span>}
        </div>
      )}

      <TableCard minWidth={980}
        head={['Domain', 'MX', 'SPF', 'DKIM', 'DMARC', ['Inboxes', true], 'Health', 'Status', ['Actions', true]]}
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
              {['mx', 'spf', 'dkim', 'dmarc'].map((k) => {
                const liveDns = dnsOf(d.name)
                return (
                  <td key={k} className={cellClass}>
                    {liveDns ? <span title="Checked live by Instantly"><DnsStatus state={liveDns[k]} /></span>
                      : k === 'mx' ? <DnsStatus state="unknown" />
                        : (
                          <button type="button" onClick={() => cycle(d, k)} title="No inbox in Instantly yet: click to set by hand (unknown, OK, missing)">
                            <DnsStatus state={d[k]} />
                          </button>
                        )}
                  </td>
                )
              })}
              <td className={`${cellClass} text-right font-mono text-xs`}>
                <span className={n < TARGET.inboxesPerDomain ? 'text-warn' : ''}>{n}</span> <span className="text-muted">/ {TARGET.inboxesPerDomain}</span>
                {n > 0 && <div className="text-[10px] font-normal text-muted">{warmingOn(d.name)} warming</div>}
              </td>
              <td className={cellClass}><DomainHealth h={healthOf(d.name)} spamRate={d.spamRate} spamCheckedOn={d.spamCheckedOn} over={over} limit={rules.spamPausePct} /></td>
              <td className={cellClass}>
                <Badge tone={d.status === 'paused' ? 'warn' : 'ok'}>{d.status === 'paused' ? 'Paused' : 'Active'}</Badge>
              </td>
              <td className={cellClass}>
                <div className="flex justify-end gap-1.5">
                  <Button variant="small" onClick={() => setEditing(d)}>Edit</Button>
                  {d.status === 'paused'
                    ? <Button variant="small" loading={busy === d.name} onClick={async () => { if (await pauseLive(d.name, false)) update((st) => resumeDomain(st, d.name)) }}>Resume</Button>
                    : <Button variant="small" loading={busy === d.name} onClick={async () => { if (await pauseLive(d.name, true)) update((st) => pauseDomain(st, d.name)) }} title="Also pauses its inboxes in Instantly">Pause</Button>}
                  <Button variant="small" className={removeClass} onClick={() => remove(d)}>Remove</Button>
                </div>
              </td>
            </tr>
          )
        })}
      </TableCard>
      <p className="text-[10px] text-muted">
        {num(domains.length)} domains · Health = Instantly's warm-up health score of the domain's inboxes (share of warm-up emails that
        landed in the inbox, last 7 days), aim for 90%+ before any sending · pausing a domain also pauses its inboxes · a domain above
        {' '}{rules.spamPausePct}% Gmail spam (Postmaster) is paused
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


/** Health column: ring with the domain's warm-up health from Instantly, plus last-7-day inbox and spam counts. */
function DomainHealth({ h, spamRate, spamCheckedOn, over, limit }) {
  const gmail = spamRate == null || spamRate === '' ? null : Number(spamRate)
  let score = null, empty = '—', line1 = 'No inboxes in Instantly', line2 = null
  if (h) {
    const s7 = h.last7
    if (h.state === 'scored') {
      score = h.score
      line1 = `${num(s7.inbox)} inbox · ${num(s7.spam)} spam`
      line2 = h.lowest ? `${h.lowest.email.split('@')[0]}@ at ${h.lowest.score}%`
        : s7.sent < 20 ? `Early: ${num(s7.sent)} email${s7.sent === 1 ? '' : 's'} so far`
          : h.score >= 90 ? 'Healthy' : 'Below the 90% goal'
    } else if (h.state === 'starting') {
      line1 = h.days ? `Warming up · day ${h.days}` : 'Warming up'
      line2 = 'Score after first emails'
    } else {
      line1 = 'Warm-up off'
    }
    if (h.problems) line2 = `${h.problems} inbox${h.problems === 1 ? '' : 'es'} with a problem`
  }
  const tip = [
    'Instantly warm-up health: share of warm-up emails that landed in the inbox, last 7 days (weighted by inbox).',
    h ? `Last 7 days: ${h.last7.sent} sent, ${h.last7.inbox} inbox, ${h.last7.spam} spam.` : '',
    gmail != null ? `Gmail spam rate (Postmaster): ${pctText(gmail)}${spamCheckedOn ? `, checked ${spamCheckedOn}` : ''}. Pause limit ${pctText(limit)}.` : '',
  ].filter(Boolean).join('\n')
  return (
    <div className="flex min-w-[170px] items-center gap-2.5" title={tip}>
      <HealthRing score={score} empty={empty} size={44} />
      <div className="text-[11px] leading-tight">
        <div className="font-medium text-ink">{line1}</div>
        {line2 && <div className={h?.problems ? 'text-bad' : 'text-muted'}>{line2}</div>}
        {gmail != null && <div className={over ? 'font-semibold text-bad' : 'text-muted'}>Gmail spam {pctText(gmail)}</div>}
      </div>
    </div>
  )
}
