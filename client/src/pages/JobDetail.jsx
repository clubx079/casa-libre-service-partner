import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, Download, Inbox, RefreshCw, Search as SearchIcon } from 'lucide-react'
import { navigate } from '../router.js'
import { Badge, Button, Card, Empty, ErrorBanner, Page, StatTile, Tab } from '../ui.jsx'
import { EmailStatus, JobStatus, MatchStatus, OwnerConfirmed } from '../status.jsx'
import { cleanTitle, dateTime, domainOf, duration, jobTitle, num, pct } from '../format.js'
import LeadModal from './LeadModal.jsx'

const ACTIVE = ['queued', 'running']
const reActive = (j) => ACTIVE.includes(j?.stats?.reenrich?.status)

// Business addresses: every email that is not the owner's. Old leads keep their old status words.
const BIZ_STATUS = { verified: 'verified', valid: 'verified', catch_all: 'catch_all', 'catch-all': 'catch-all' }
export const businessEmails = (l) => (l.emails || []).filter((e) => !e.owner && e.email !== l.decisionMaker?.email)
export const bizEmailStatus = (e) => (e ? BIZ_STATUS[e.status] || (e.type === 'generic' ? 'generic' : 'found') : null)
const ownerPhone = (l) => l.decisionMaker?.phone || null

const FILTERS = [
  ['all', 'All', () => true],
  ['owner', 'With owner', (l) => Boolean(l.decisionMaker)],
  ['confirmed', 'Owner confirmed', (l) => l.decisionMaker?.confirmed === true],
  ['ownerEmail', 'Owner email', (l) => Boolean(l.decisionMaker?.email)],
  ['verified', 'Verified email', (l) => ['verified', 'found', 'web'].includes(l.emailStatus)],
  ['linkedin', 'Owner LinkedIn', (l) => Boolean(l.decisionMaker?.linkedin)],
  ['whatsapp', 'WhatsApp', (l) => Boolean(l.whatsapp?.length)],
  ['outside', 'Outside country', (l) => Boolean(l.outsideCountry)],
]

export default function JobDetail({ api, base, id, info, refresh: onChanged }) {
  const [job, setJob] = useState(null)
  const [leads, setLeads] = useState([])
  const [logs, setLogs] = useState([])
  const [error, setError] = useState(null)
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const [openLead, setOpenLead] = useState(null)
  const [showLog, setShowLog] = useState(false)
  const [busy, setBusy] = useState(null)
  const [listen, setListen] = useState(0) // bump to (re)open the live event stream
  const logRef = useRef(null)
  const me = info?.me
  const canReenrich = me?.kind === 'admin' || me?.role === 'owner'

  useEffect(() => {
    let cancelled = false
    Promise.all([api.job(id), api.leads(id)]).then(([j, l]) => {
      if (cancelled) return
      setJob(j); setLeads(l); setLogs(j.logs || [])
      if (ACTIVE.includes(j.status) || reActive(j)) setListen((n) => n + 1)
    }).catch(() => setError("Couldn't load this search. It may have been deleted."))
    return () => { cancelled = true }
  }, [id, api])

  useEffect(() => {
    if (!listen) return undefined
    const es = api.events(id)
    const reload = () => Promise.all([api.job(id), api.leads(id)]).then(([j, l]) => { setJob(j); setLeads(l) }).catch(() => {})
    es.onmessage = (m) => {
      const e = JSON.parse(m.data)
      if (e.type === 'lead') {
        setLeads((prev) => (prev.some((x) => x.id === e.lead.id)
          ? (e.replace ? prev.map((x) => (x.id === e.lead.id ? e.lead : x)) : prev)
          : [...prev, e.lead]))
      } else if (e.type === 'stats') setJob((prev) => prev && { ...prev, stats: { ...e.stats, reenrich: e.stats.reenrich || prev.stats?.reenrich } })
      else if (e.type === 'reenrich') {
        setJob((prev) => prev && { ...prev, stats: { ...prev.stats, reenrich: e.reenrich } })
        if (!ACTIVE.includes(e.reenrich?.status)) { es.close(); reload() }
      } else if (e.type === 'log') setLogs((prev) => [...prev.slice(-299), e])
      else if (e.type === 'status') {
        setJob((prev) => prev && { ...prev, status: e.status, error: e.error })
        onChanged?.()
        if (!ACTIVE.includes(e.status)) { es.close(); api.leads(id).then(setLeads) }
      }
    }
    return () => es.close()
  }, [listen, id, api]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { logRef.current?.scrollTo({ top: logRef.current.scrollHeight }) }, [logs, showLog])

  const counts = useMemo(() => Object.fromEntries(FILTERS.map(([k, , fn]) => [k, leads.filter(fn).length])), [leads])
  const visible = useMemo(() => {
    const fn = FILTERS.find((f) => f[0] === filter)[2]
    const q = query.trim().toLowerCase()
    return leads.filter(fn)
      .filter((l) => !q || [l.business, l.email, l.decisionMaker?.name, l.address, l.phone, l.website].join(' ').toLowerCase().includes(q))
      .sort((a, b) => (b.score || 0) - (a.score || 0))
  }, [leads, filter, query])

  if (error) return <ErrorBanner>{error}</ErrorBanner>
  if (!job) return <p className="text-[12px] text-muted">Loading…</p>

  const s = job.stats || {}
  const active = ACTIVE.includes(job.status)
  const re = s.reenrich
  const reRunning = reActive(job)
  const progress = Math.min(100, (s.qualified / job.target) * 100)
  const lastLog = logs[logs.length - 1]?.msg

  const stop = async () => { setBusy('stop'); await api.cancel(id); setBusy(null) }
  const reenrich = async () => {
    if (!confirm(`Research the ${num(leads.length)} saved leads of this search again with the current engine? No new businesses are added and today's lead quota is not used. Owner emails that were only guessed are removed.`)) return
    setBusy('reenrich')
    try {
      const j = await api.reenrich(id)
      setJob((prev) => ({ ...prev, stats: { ...(prev?.stats || {}), ...(j?.stats || {}) } }))
      setListen((n) => n + 1)
    } catch (e) { alert(e.message) }
    setBusy(null)
  }
  const remove = async () => {
    if (!confirm(`Delete the search "${jobTitle(job)}" and its ${num(leads.length)} leads for good? This can't be undone.`)) return
    await api.remove(id)
    onChanged?.()
    navigate(`${base}/searches`)
  }

  return (
    <Page
      title={jobTitle(job)}
      back={{ href: `${base}/searches`, label: 'All searches' }}
      subtitle={`Started ${dateTime(job.created_at)} · target ${num(job.target)} leads · ${duration(s.elapsedMs)}`}
      actions={(
        <>
          {active && <Button onClick={stop} loading={busy === 'stop'}>{busy === 'stop' ? 'Stopping…' : 'Stop search'}</Button>}
          {reRunning && <Button onClick={stop} loading={busy === 'stop'}>{busy === 'stop' ? 'Stopping…' : 'Stop re-enrich'}</Button>}
          {!active && !reRunning && canReenrich && leads.length > 0 && (
            <Button onClick={reenrich} loading={busy === 'reenrich'} title="Research the saved leads again (owner, emails, phones, WhatsApp, LinkedIn). Does not use the daily quota.">
              <RefreshCw size={15} aria-hidden /> Re-enrich
            </Button>
          )}
          {!active && !reRunning && <Button variant="danger" onClick={remove}>Delete</Button>}
          <Button variant="primary" href={api.exportUrl(id)} className={leads.length ? '' : 'pointer-events-none opacity-50'}>
            <Download size={15} aria-hidden /> Export CSV
          </Button>
        </>
      )}
    >
      <Card>
        <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <p className="text-xs font-medium text-secondary">Leads found</p>
              <JobStatus status={job.status} />
            </div>
            <p className="mt-2 text-4xl font-bold tracking-head text-ink">
              {num(s.qualified)} <span className="text-2xl text-muted">/ {num(job.target)}</span>
            </p>
          </div>
          <p className="max-w-md text-[12px] text-muted md:text-right" title={lastLog}>
            {job.status === 'queued' && job.queuePosition > 0 ? `Waiting for another search to finish (number ${job.queuePosition} in line).`
              : active ? lastLog || 'Starting…'
                : s.stopReason === 'quota' ? "Stopped early: today's lead quota is used up. It resets at midnight, Berlin time."
                  : job.status === 'completed' ? `Finished. ${num(s.discovered)} businesses checked to find these leads.${s.outsideCountry ? ` ${num(s.outsideCountry)} places outside the searched country were left out.` : ''}`
                    : job.error || 'This search was stopped before it reached the target.'}
          </p>
        </div>
        <div className="mt-4 h-1.5 overflow-hidden rounded-pill bg-bone" role="progressbar" aria-valuenow={s.qualified} aria-valuemin={0} aria-valuemax={job.target} aria-label="Leads found">
          <div className="h-full rounded-pill bg-ink transition-[width] duration-200" style={{ width: `${Math.max(progress, s.qualified ? 2 : 0)}%` }} />
        </div>

        <div className="mt-5 grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
          <StatTile label="Businesses checked" value={num(s.discovered)}
            sub={`${num(s.skipped)} skipped${s.outsideCountry ? `, ${num(s.outsideCountry)} outside the country` : ' by your filters'}`} />
          <StatTile label="Owner named" value={num(s.withDecisionMaker)}
            sub={s.withOwnerConfirmed != null ? `${num(s.withOwnerConfirmed)} confirmed` : `${pct(s.withDecisionMaker, s.qualified)} of leads`} />
          <StatTile label="Owner email" value={num(s.withDecisionMakerEmail)} sub={`${pct(s.withDecisionMakerEmail, s.qualified)} of leads`} />
          <StatTile label="Owner LinkedIn" value={num(s.withLinkedIn)} sub={`${pct(s.withLinkedIn, s.qualified)} of leads`} />
          <StatTile label="With email" value={num(s.withEmail)} sub={`${pct(s.withEmail, s.qualified)} of leads`} />
          <StatTile label="With phone" value={num(s.withPhone)} sub={`${pct(s.withPhone, s.qualified)} of leads`} />
          <StatTile label="WhatsApp" value={num(s.withWhatsApp)} sub={s.withWhatsApp != null ? `${pct(s.withWhatsApp, s.qualified)} of leads` : 'Not counted in older searches'} />
        </div>

        {re && <ReenrichPanel re={re} />}

        {logs.length > 0 && (
          <div className="mt-5 border-t border-line pt-4">
            <button type="button" onClick={() => setShowLog((v) => !v)} aria-expanded={showLog}
              className="inline-flex items-center gap-1.5 text-[12px] font-medium text-ink/60 hover:text-ink">
              <ChevronDown size={14} className={`transition-transform ${showLog ? 'rotate-180' : ''}`} aria-hidden />
              {showLog ? 'Hide activity' : `Show activity (${num(logs.length)} events)`}
            </button>
            {showLog && (
              <div ref={logRef} className="cl-scroll mt-3 max-h-56 overflow-y-auto rounded-input border border-line bg-bone p-3 font-mono text-[11px] leading-relaxed text-body">
                {logs.map((l, i) => (
                  <div key={i}><span className="text-muted">{new Date(l.t).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span> {l.msg}</div>
                ))}
              </div>
            )}
          </div>
        )}
      </Card>

      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-1.5">
          {FILTERS.filter(([key]) => key !== 'outside' || counts.outside > 0).map(([key, label]) => (
            <Tab key={key} on={filter === key} count={counts[key]} onClick={() => setFilter(key)}>{label}</Tab>
          ))}
        </div>
        <label className="relative block lg:w-72">
          <SearchIcon size={14} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-muted" aria-hidden />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter by name, email, phone…" aria-label="Filter leads"
            className="w-full rounded-pill border border-line bg-card py-2 pl-9 pr-3.5 text-[13px] outline-none focus:border-ink/60" />
        </label>
      </div>

      <div className="overflow-hidden rounded-[14px] border border-line bg-card">
        {visible.length === 0 ? (
          <Empty icon={Inbox}
            title={leads.length ? 'No leads match this view' : active ? 'Looking for businesses…' : 'No leads saved'}
            hint={leads.length ? 'Change the filter or clear the search box.' : active ? 'Leads appear here as soon as each business is checked.' : 'Try a broader location or fewer filters.'} />
        ) : (
          <div className="cl-scroll max-h-[640px] overflow-auto">
            <table className="w-full min-w-[1500px] text-left">
              <thead className="sticky top-0 z-10 border-b border-line bg-bone">
                <tr className="text-[10px] font-semibold uppercase tracking-wider text-muted">
                  <th className="px-4 py-2.5">Business</th>
                  <th className="px-4 py-2.5">Owner</th>
                  <th className="px-4 py-2.5">Owner email</th>
                  <th className="px-4 py-2.5">Owner phone</th>
                  <th className="px-4 py-2.5">Owner LinkedIn</th>
                  <th className="px-4 py-2.5">Business email</th>
                  <th className="px-4 py-2.5">Business phone</th>
                  <th className="px-4 py-2.5">WhatsApp</th>
                  <th className="px-4 py-2.5">Website</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((l) => <LeadRow key={l.id} lead={l} onOpen={() => setOpenLead(l)} />)}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <p className="text-[10px] text-muted">
        Sorted by lead quality · click a row for every email, phone and person found, and how each one was found · an owner email is shown only when it is published or the mail server confirmed it, never guessed · nothing is sent
      </p>

      {openLead && <LeadModal api={api} jobId={id} lead={openLead} onClose={() => setOpenLead(null)} />}
    </Page>
  )
}

const dash = <span className="text-muted">—</span>

function LeadRow({ lead: l, onOpen }) {
  const dm = l.decisionMaker
  const stop = (e) => e.stopPropagation()
  const biz = businessEmails(l)[0]
  const oPhone = ownerPhone(l)
  const bizPhone = l.phone && l.phone !== oPhone ? l.phone : (l.phones || []).map((p) => p.display).find((d) => d !== oPhone) || null
  return (
    <tr onClick={onOpen} onKeyDown={(e) => e.key === 'Enter' && onOpen()} tabIndex={0}
      className="cursor-pointer border-b border-line align-top transition-colors last:border-0 hover:bg-bone focus-visible:bg-bone">
      <td className="max-w-[240px] px-4 py-3">
        <div className="truncate text-[13px] font-medium text-ink" title={l.business}>{l.business}</div>
        <div className="truncate text-[11px] text-muted" title={l.address || ''}>
          {[l.category, l.rating ? `${l.rating} rating${l.reviews ? ` (${num(l.reviews)})` : ''}` : null].filter(Boolean).join(' · ') || '—'}
        </div>
        {l.outsideCountry && <div className="mt-1"><Badge tone="warn" title={l.notes?.find((n) => /^outside the searched country/.test(n)) || ''}>Outside country</Badge></div>}
      </td>
      <td className="max-w-[210px] px-4 py-3">
        {dm ? (
          <>
            <div className="truncate text-[13px] font-medium text-ink" title={dm.name}>{dm.name}</div>
            <div className="truncate text-[11px] text-muted" title={cleanTitle(dm.title)}>{cleanTitle(dm.title) || dm.role}</div>
            <div className="mt-1"><OwnerConfirmed dm={dm} /></div>
          </>
        ) : dash}
      </td>
      <td className="max-w-[230px] px-4 py-3">
        {dm?.email ? (
          <>
            <div className="truncate font-mono text-xs text-ink" title={dm.email}>{dm.email}</div>
            <div className="mt-1"><EmailStatus status={dm.emailStatus} /></div>
          </>
        ) : dash}
      </td>
      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-body">
        {oPhone || dash}
        {oPhone && dm?.phoneConfidence && dm.phoneConfidence !== 'high' && <div className="mt-0.5 text-[11px] text-muted">{dm.phoneConfidence} match</div>}
      </td>
      <td className="px-4 py-3" onClick={stop}>
        {dm?.linkedin ? (
          <div className="flex flex-col items-start gap-1">
            <a href={dm.linkedin} target="_blank" rel="noreferrer" className="text-[12px] font-medium text-ink underline underline-offset-2 hover:text-ink/70">Profile ↗</a>
            <MatchStatus level={dm.linkedinConfidence} />
          </div>
        ) : dash}
      </td>
      <td className="max-w-[230px] px-4 py-3">
        {biz ? (
          <>
            <div className="truncate font-mono text-xs text-ink" title={biz.email}>{biz.email}</div>
            <div className="mt-1"><EmailStatus status={bizEmailStatus(biz)} /></div>
          </>
        ) : dash}
      </td>
      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-body">
        {bizPhone || dash}
        {l.mobile && l.mobile !== bizPhone && l.mobile !== oPhone && <div className="mt-0.5 text-[11px] text-muted">Mobile {l.mobile}</div>}
      </td>
      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-body" onClick={stop}>
        {l.whatsapp?.length ? l.whatsapp.slice(0, 2).map((w) => (
          <a key={w} href={`https://wa.me/${String(w).replace(/\D/g, '')}`} target="_blank" rel="noreferrer" className="block underline underline-offset-2 hover:text-ink">{w}</a>
        )) : dash}
        {l.whatsapp?.length > 2 && <div className="text-[11px] text-muted">+{l.whatsapp.length - 2} more</div>}
      </td>
      <td className="max-w-[180px] px-4 py-3" onClick={stop}>
        {l.website ? (
          <a href={l.website} target="_blank" rel="noreferrer" className="block truncate font-mono text-xs text-body underline underline-offset-2 hover:text-ink" title={l.website}>
            {domainOf(l.website)} ↗
          </a>
        ) : dash}
      </td>
    </tr>
  )
}

const RE_STATUS = { queued: 'Re-enrich queued', running: 'Re-enriching', completed: 'Re-enrich finished', cancelled: 'Re-enrich stopped', interrupted: 'Re-enrich interrupted', failed: 'Re-enrich failed' }
const RE_TONE = { queued: 'neutral', running: 'info', completed: 'ok', cancelled: 'warn', interrupted: 'warn', failed: 'bad' }

function ReenrichPanel({ re }) {
  const running = ACTIVE.includes(re.status)
  const total = re.total || 0
  const done = (re.done || 0) + (re.failed || 0)
  return (
    <div className="mt-5 border-t border-line pt-4">
      <div className="flex flex-wrap items-center gap-2 text-[12px]">
        <Badge tone={RE_TONE[re.status] || 'neutral'}>{RE_STATUS[re.status] || re.status}</Badge>
        {total > 0 && <span className="text-body">{num(done)} of {num(total)} saved leads</span>}
        {(re.finishedAt || re.startedAt) && <span className="text-muted">{dateTime(re.finishedAt || re.startedAt)}</span>}
        <span className="text-muted">No new businesses, the daily quota is not used.</span>
      </div>
      {running && total > 0 && (
        <div className="mt-2 h-1.5 overflow-hidden rounded-pill bg-bone" role="progressbar" aria-valuenow={done} aria-valuemin={0} aria-valuemax={total} aria-label="Re-enrich progress">
          <div className="h-full rounded-pill bg-ink transition-[width] duration-200" style={{ width: `${Math.max(2, (done / total) * 100)}%` }} />
        </div>
      )}
      {(re.done > 0 || re.failed > 0) && (
        <p className="mt-2 text-[12px] text-muted">
          {[
            `${num(re.owners)} with an owner (${num(re.ownersConfirmed)} confirmed)`,
            `${num(re.ownerEmails)} real owner emails`,
            re.guessedEmailsDropped ? `${num(re.guessedEmailsDropped)} guessed owner emails removed` : null,
            re.ownersReplaced ? `${num(re.ownersReplaced)} old owners replaced or removed` : null,
            re.outsideCountry ? `${num(re.outsideCountry)} outside ${re.country || 'the searched country'} (flagged)` : null,
            re.failed ? `${num(re.failed)} failed` : null,
          ].filter(Boolean).join(' · ')}
        </p>
      )}
      {re.error && <p className="mt-1 text-[12px] text-bad">{re.error}</p>}
    </div>
  )
}
