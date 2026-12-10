import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, Download, Inbox, Search as SearchIcon } from 'lucide-react'
import { navigate } from '../router.js'
import { Button, Card, Empty, ErrorBanner, Page, StatTile, Tab } from '../ui.jsx'
import { EmailStatus, JobStatus, MatchStatus } from '../status.jsx'
import { cleanTitle, dateTime, domainOf, duration, jobTitle, num, pct } from '../format.js'
import LeadModal from './LeadModal.jsx'

const ACTIVE = ['queued', 'running']

const FILTERS = [
  ['all', 'All', () => true],
  ['owner', 'With owner', (l) => Boolean(l.decisionMaker)],
  ['ownerEmail', 'Owner email', (l) => Boolean(l.decisionMaker?.email)],
  ['verified', 'Verified email', (l) => ['verified', 'found'].includes(l.emailStatus)],
  ['linkedin', 'Owner LinkedIn', (l) => Boolean(l.decisionMaker?.linkedin)],
]

export default function JobDetail({ api, base, id, refresh: onChanged }) {
  const [job, setJob] = useState(null)
  const [leads, setLeads] = useState([])
  const [logs, setLogs] = useState([])
  const [error, setError] = useState(null)
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const [openLead, setOpenLead] = useState(null)
  const [showLog, setShowLog] = useState(false)
  const [busy, setBusy] = useState(null)
  const logRef = useRef(null)

  useEffect(() => {
    let es = null
    let cancelled = false
    Promise.all([api.job(id), api.leads(id)]).then(([j, l]) => {
      if (cancelled) return
      setJob(j); setLeads(l); setLogs(j.logs || [])
      if (!ACTIVE.includes(j.status)) return
      es = api.events(id)
      es.onmessage = (m) => {
        const e = JSON.parse(m.data)
        if (e.type === 'lead') setLeads((prev) => (prev.some((x) => x.id === e.lead.id) ? prev : [...prev, e.lead]))
        else if (e.type === 'stats') setJob((prev) => prev && { ...prev, stats: e.stats })
        else if (e.type === 'log') setLogs((prev) => [...prev.slice(-299), e])
        else if (e.type === 'status') {
          setJob((prev) => prev && { ...prev, status: e.status, error: e.error })
          onChanged?.()
          if (!ACTIVE.includes(e.status)) { es.close(); api.leads(id).then(setLeads) }
        }
      }
    }).catch(() => setError("Couldn't load this search. It may have been deleted."))
    return () => { cancelled = true; es?.close() }
  }, [id, api]) // eslint-disable-line react-hooks/exhaustive-deps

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

  const s = job.stats
  const active = ACTIVE.includes(job.status)
  const progress = Math.min(100, (s.qualified / job.target) * 100)
  const lastLog = logs[logs.length - 1]?.msg

  const stop = async () => { setBusy('stop'); await api.cancel(id); setBusy(null) }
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
          {!active && <Button variant="danger" onClick={remove}>Delete</Button>}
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
                  : job.status === 'completed' ? `Finished. ${num(s.discovered)} businesses checked to find these leads.`
                    : job.error || 'This search was stopped before it reached the target.'}
          </p>
        </div>
        <div className="mt-4 h-1.5 overflow-hidden rounded-pill bg-bone" role="progressbar" aria-valuenow={s.qualified} aria-valuemin={0} aria-valuemax={job.target} aria-label="Leads found">
          <div className="h-full rounded-pill bg-ink transition-[width] duration-200" style={{ width: `${Math.max(progress, s.qualified ? 2 : 0)}%` }} />
        </div>

        <div className="mt-5 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          <StatTile label="Businesses checked" value={num(s.discovered)} sub={`${num(s.skipped)} skipped by your filters`} />
          <StatTile label="With email" value={num(s.withEmail)} sub={`${pct(s.withEmail, s.qualified)} of leads`} />
          <StatTile label="With phone" value={num(s.withPhone)} sub={`${pct(s.withPhone, s.qualified)} of leads`} />
          <StatTile label="Owner named" value={num(s.withDecisionMaker)} sub={`${pct(s.withDecisionMaker, s.qualified)} of leads`} />
          <StatTile label="Owner email" value={num(s.withDecisionMakerEmail)} sub={`${pct(s.withDecisionMakerEmail, s.qualified)} of leads`} />
          <StatTile label="Owner LinkedIn" value={num(s.withLinkedIn)} sub={`${pct(s.withLinkedIn, s.qualified)} of leads`} />
        </div>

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
          {FILTERS.map(([key, label]) => (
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
            <table className="w-full min-w-[1080px] text-left">
              <thead className="sticky top-0 z-10 border-b border-line bg-bone">
                <tr className="text-[10px] font-semibold uppercase tracking-wider text-muted">
                  <th className="px-4 py-2.5">Business</th>
                  <th className="px-4 py-2.5">Owner / decision maker</th>
                  <th className="px-4 py-2.5">Best email</th>
                  <th className="px-4 py-2.5">Phone</th>
                  <th className="px-4 py-2.5">Owner LinkedIn</th>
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
        Sorted by lead quality · click a row for every email, phone and person found · emails are checked with the mail server, nothing is sent
      </p>

      {openLead && <LeadModal lead={openLead} onClose={() => setOpenLead(null)} />}
    </Page>
  )
}

function LeadRow({ lead: l, onOpen }) {
  const dm = l.decisionMaker
  const stop = (e) => e.stopPropagation()
  return (
    <tr onClick={onOpen} onKeyDown={(e) => e.key === 'Enter' && onOpen()} tabIndex={0}
      className="cursor-pointer border-b border-line align-top transition-colors last:border-0 hover:bg-bone focus-visible:bg-bone">
      <td className="max-w-[240px] px-4 py-3">
        <div className="truncate text-[13px] font-medium text-ink" title={l.business}>{l.business}</div>
        <div className="truncate text-[11px] text-muted" title={l.address || ''}>
          {[l.category, l.rating ? `${l.rating} rating${l.reviews ? ` (${num(l.reviews)})` : ''}` : null].filter(Boolean).join(' · ') || '—'}
        </div>
      </td>
      <td className="max-w-[210px] px-4 py-3">
        {dm ? (
          <>
            <div className="truncate text-[13px] font-medium text-ink" title={dm.name}>{dm.name}</div>
            <div className="truncate text-[11px] text-muted" title={cleanTitle(dm.title)}>{cleanTitle(dm.title) || dm.role}</div>
          </>
        ) : <span className="text-muted">—</span>}
      </td>
      <td className="max-w-[260px] px-4 py-3">
        {l.email ? (
          <>
            <div className="truncate font-mono text-xs text-ink" title={l.email}>{l.email}</div>
            <div className="mt-1"><EmailStatus status={l.emailStatus} /></div>
          </>
        ) : <span className="text-muted">—</span>}
      </td>
      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-body">
        {l.phone || <span className="text-muted">—</span>}
        {l.mobile && l.mobile !== l.phone && <div className="mt-0.5 text-[11px] text-muted">Mobile {l.mobile}</div>}
      </td>
      <td className="px-4 py-3" onClick={stop}>
        {dm?.linkedin ? (
          <div className="flex flex-col items-start gap-1">
            <a href={dm.linkedin} target="_blank" rel="noreferrer" className="text-[12px] font-medium text-ink underline underline-offset-2 hover:text-ink/70">Profile ↗</a>
            <MatchStatus level={dm.linkedinConfidence} />
          </div>
        ) : <span className="text-muted">—</span>}
      </td>
      <td className="max-w-[180px] px-4 py-3" onClick={stop}>
        {l.website ? (
          <a href={l.website} target="_blank" rel="noreferrer" className="block truncate font-mono text-xs text-body underline underline-offset-2 hover:text-ink" title={l.website}>
            {domainOf(l.website)} ↗
          </a>
        ) : <span className="text-muted">—</span>}
      </td>
    </tr>
  )
}
