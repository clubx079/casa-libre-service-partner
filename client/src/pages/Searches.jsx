import { useMemo, useState } from 'react'
import { Download, Search as SearchIcon } from 'lucide-react'
import { Button, Empty, Page, Tab } from '../ui.jsx'
import { JobStatus } from '../status.jsx'
import { dateTime, duration, jobTitle, num, pct } from '../format.js'

const FILTERS = [
  ['all', 'All', () => true],
  ['running', 'Running', (j) => j.status === 'running' || j.status === 'queued'],
  ['completed', 'Completed', (j) => j.status === 'completed'],
  ['stopped', 'Stopped', (j) => ['cancelled', 'interrupted', 'failed'].includes(j.status)],
]

export default function Searches({ api, base, jobs, refresh: onChanged }) {
  const [filter, setFilter] = useState('all')
  const list = useMemo(() => (jobs || []).filter(FILTERS.find((f) => f[0] === filter)[2]), [jobs, filter])
  const totalLeads = (jobs || []).reduce((s, j) => s + (j.stats.qualified || 0), 0)

  const remove = async (j) => {
    if (!confirm(`Delete the search "${jobTitle(j)}" and its ${num(j.stats.qualified)} leads for good? This can't be undone.`)) return
    await api.remove(j.id)
    onChanged()
  }

  return (
    <Page title="Searches" subtitle={jobs ? `${num(jobs.length)} searches · ${num(totalLeads)} leads saved on this computer` : 'Loading…'}
      actions={<Button variant="primary" href={`${base}/new`}>New search</Button>}>
      <div className="flex flex-wrap items-center gap-1.5">
        {FILTERS.map(([key, label, fn]) => (
          <Tab key={key} on={filter === key} count={(jobs || []).filter(fn).length} onClick={() => setFilter(key)}>{label}</Tab>
        ))}
      </div>

      <div className="overflow-hidden rounded-[14px] border border-line bg-card">
        {jobs == null ? (
          <p className="px-5 py-4 text-[12px] text-muted">Loading…</p>
        ) : list.length === 0 ? (
          <Empty icon={SearchIcon} title={jobs.length ? 'Nothing in this view' : 'No searches yet'}
            hint={jobs.length ? 'Try another filter.' : 'Start a search to find businesses and their owners.'}
            action={!jobs.length && <Button variant="primary" href={`${base}/new`}>New search</Button>} />
        ) : (
          <div className="cl-scroll overflow-x-auto">
            <table className="w-full min-w-[900px] text-left">
              <thead className="border-b border-line bg-bone">
                <tr className="text-[10px] font-semibold uppercase tracking-wider text-muted">
                  <th className="px-4 py-2.5">Search</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5 text-right">Leads</th>
                  <th className="px-4 py-2.5 text-right">With owner</th>
                  <th className="px-4 py-2.5 text-right">Owner email</th>
                  <th className="px-4 py-2.5 text-right">Owner LinkedIn</th>
                  <th className="px-4 py-2.5">Started</th>
                  <th className="px-4 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {list.map((j) => {
                  const s = j.stats
                  const active = j.status === 'running' || j.status === 'queued'
                  return (
                    <tr key={j.id} className="border-b border-line transition-colors last:border-0 hover:bg-bone">
                      <td className="px-4 py-3">
                        <a href={`${base}/searches/${j.id}`} className="text-[13px] font-medium text-ink hover:underline">{jobTitle(j)}</a>
                        <div className="text-[11px] text-muted">{num(s.discovered)} businesses checked{s.elapsedMs ? ` · ${duration(s.elapsedMs)}` : ''}</div>
                      </td>
                      <td className="px-4 py-3"><JobStatus status={j.status} /></td>
                      <td className="whitespace-nowrap px-4 py-3 text-right font-mono text-xs">{num(s.qualified)} / {num(j.target)}</td>
                      <td className="px-4 py-3 text-right font-mono text-xs">{num(s.withDecisionMaker)} <span className="text-muted">{pct(s.withDecisionMaker, s.qualified)}</span></td>
                      <td className="px-4 py-3 text-right font-mono text-xs">{num(s.withDecisionMakerEmail)} <span className="text-muted">{pct(s.withDecisionMakerEmail, s.qualified)}</span></td>
                      <td className="px-4 py-3 text-right font-mono text-xs">{num(s.withLinkedIn)} <span className="text-muted">{pct(s.withLinkedIn, s.qualified)}</span></td>
                      <td className="px-4 py-3 font-mono text-xs text-body">{dateTime(j.created_at)}</td>
                      <td className="px-4 py-3">
                        <div className="flex justify-end gap-1.5">
                          <Button variant="small" href={`${base}/searches/${j.id}`}>Open</Button>
                          {s.qualified > 0 && <Button variant="small" href={api.exportUrl(j.id)} aria-label={`Export ${jobTitle(j)} as CSV`}><Download size={12} aria-hidden /> CSV</Button>}
                          {!active && <Button variant="small" className="!border-bad !text-bad hover:!bg-bad-bg" onClick={() => remove(j)}>Delete</Button>}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Page>
  )
}
