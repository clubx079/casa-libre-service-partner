import { useCallback, useEffect, useState } from 'react'
import { Download, FileText, Landmark } from 'lucide-react'
import { Badge, Button, Empty, ErrorBanner, inputClass, Page } from '../ui.jsx'
import { JobStatus } from '../status.jsx'
import DailySchedule from './lenders/DailySchedule.jsx'
import { dateTime, duration, num } from '../format.js'

// Lender lead engine runs (private / hard-money / DSCR lenders). Each run writes leads.csv (Aerophone columns
// first), leads.json and report.md on the server under runs/<workspace>/<date>-<name>/, and when it ends its
// lenders are saved to the Lead Finder DB (Lender leads page).

export default function Lenders({ api, canEdit = true }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [open, setOpen] = useState(null)

  const load = useCallback(() => {
    api.lenderJobs().then((d) => { setData(d); setError(null) }).catch((e) => setError(e.message))
  }, [api])

  useEffect(() => {
    load()
    const t = setInterval(load, 5000)
    return () => clearInterval(t)
  }, [load])

  const jobs = data?.jobs
  return (
    <Page title="Lender runs" subtitle="Small private, hard-money and DSCR lenders: owner, contacts, ads and reviews, in two sections: grade A (good leads) and grade B (the others).">
      {error && <ErrorBanner>{error}</ErrorBanner>}
      <DailySchedule api={api} canEdit={canEdit} onChanged={load} />
      <div className="overflow-hidden rounded-[14px] border border-line bg-card">
        {jobs == null ? (
          <p className="px-5 py-4 text-[12px] text-muted">Loading…</p>
        ) : jobs.length === 0 ? (
          <Empty icon={Landmark} title="No lender runs yet" hint="Runs from the daily schedule show here." />
        ) : (
          <div className="cl-scroll overflow-x-auto">
            <table className="w-full min-w-[920px] text-left">
              <thead className="border-b border-line bg-bone">
                <tr className="text-[10px] font-semibold uppercase tracking-wider text-muted">
                  <th className="px-4 py-2.5">Run</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5 text-right">Kept</th>
                  <th className="px-4 py-2.5 text-right" title="Fit level: strong / medium / weak">Fit: S / M / W</th>
                  <th className="px-4 py-2.5 text-right">With owner</th>
                  <th className="px-4 py-2.5 text-right">Paid APIs</th>
                  <th className="px-4 py-2.5">Started</th>
                  <th className="px-4 py-2.5 text-right">Files</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((j) => {
                  const s = j.stats || {}
                  return [
                    <tr key={j.id} className="border-b border-line hover:bg-bone">
                      <td className="px-4 py-3">
                        <button type="button" className="text-left text-[13px] font-medium text-ink hover:underline" onClick={() => setOpen(open === j.id ? null : j.id)}>{j.run || j.name}</button>
                        <div className="text-[11px] text-muted">
                          {j.options?.enrich ? `re-enrich ${j.options.enrich.grades.join('/')}${j.options.enrich.runs ? ` from ${j.options.enrich.runs}` : ''}` : j.options?.onlyGold ? 'gold set' : (j.options?.states || []).join(', ')} · limit {num(j.options?.limit)}{j.options?.from ? ` · from ${j.options.from}` : ''}{s.elapsedMs ? ` · ${duration(s.elapsedMs)}` : ''}
                        </div>
                      </td>
                      <td className="px-4 py-3"><JobStatus status={j.status} />{s.stage && j.status === 'running' && <div className="mt-1 text-[11px] text-muted">{s.doing || s.stage}</div>}</td>
                      <td className="px-4 py-3 text-right font-mono text-xs">{num(s.kept)} <span className="text-muted">({num(s.blocked)} blocked)</span></td>
                      <td className="px-4 py-3 text-right font-mono text-xs">{num(s.gradeA)} / {num(s.gradeB)} / {num(s.gradeC)}</td>
                      <td className="px-4 py-3 text-right font-mono text-xs">{num(s.withDecisionMaker)}</td>
                      <td className="px-4 py-3 text-right"><RunSpend spend={s.spend} /></td>
                      <td className="px-4 py-3 font-mono text-xs text-body">{dateTime(j.createdAt)}</td>
                      <td className="px-4 py-3">
                        <div className="flex justify-end gap-1.5">
                          <Button variant="small" href={api.lenderFileUrl(j.id, 'leads.csv')}><Download size={12} aria-hidden /> CSV</Button>
                          <Button variant="small" href={api.lenderFileUrl(j.id, 'report.md')}><FileText size={12} aria-hidden /> Report</Button>
                        </div>
                      </td>
                    </tr>,
                    open === j.id && (
                      <tr key={`${j.id}-detail`} className="border-b border-line bg-bone/50">
                        <td colSpan={8} className="px-4 py-4"><RunDetail api={api} id={j.id} onChanged={load} /></td>
                      </tr>
                    ),
                  ]
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Page>
  )
}

function RunDetail({ api, id, onChanged }) {
  const [d, setD] = useState(null)
  const [answer, setAnswer] = useState('')
  const [msg, setMsg] = useState(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => { api.lenderJob(id).then(setD).catch((e) => setMsg(e.message)) }, [api, id])
  useEffect(() => { load(); const t = setInterval(load, 4000); return () => clearInterval(t) }, [load])
  if (!d) return <p className="text-[12px] text-muted">Loading…</p>

  const waiting = (d.run?.grok || []).some((b) => b.status === 'waiting_manual' || b.status === 'sent')
  const importAnswer = async () => {
    setBusy(true); setMsg(null)
    try {
      const r = await api.lenderGrokImport(id, answer)
      setMsg(`Merged: ${r.matched} lenders, ${r.applied} facts, ${r.conflicts} conflicts.`)
      setAnswer(''); load(); onChanged()
    } catch (e) { setMsg(e.message) } finally { setBusy(false) }
  }
  const active = d.status === 'running' || d.status === 'queued'

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="space-y-2">
        <div className="flex flex-wrap gap-1.5">
          {Object.keys(d.run?.done || {}).map((s) => <Badge key={s} tone="ok">{s}</Badge>)}
          {d.run?.missing?.length > 0 && <Badge tone="warn" title={d.run.missing.join(', ')}>{d.run.missing.length} stage(s) unavailable</Badge>}
          {d.run?.eval?.summary?.decisionMakerLoose?.precision != null && (
            <Badge tone="info">Gold: owner name {Math.round(d.run.eval.summary.decisionMakerLoose.precision * 100)}% right</Badge>
          )}
        </div>
        {d.error && <ErrorBanner>{d.error}</ErrorBanner>}
        <div className="cl-scroll max-h-56 overflow-y-auto rounded-input border border-line bg-card p-2 font-mono text-[11px] text-body">
          {(d.logs || []).slice(-40).map((l, i) => <div key={i}>{l.t.slice(11, 19)} {l.msg}</div>)}
          {!d.logs?.length && <span className="text-muted">No live log (run finished or server restarted). See the report.</span>}
        </div>
        {active && <Button variant="danger" onClick={() => api.cancelLender(id).then(load)}>Stop run</Button>}
        {!active && d.status !== 'failed' && (
          <Button variant="small" loading={busy} onClick={async () => {
            setBusy(true); setMsg(null)
            try { const r = await api.lenderSync(id); setMsg(`Saved ${r.lenders} lenders to Lender leads.`) } catch (e) { setMsg(e.message) } finally { setBusy(false) }
          }}>Save to Lender leads again</Button>
        )}
      </div>
      <div className="space-y-2">
        <div className="text-[12px] font-semibold text-ink">Grok check</div>
        {(d.run?.grok || []).length === 0 ? <p className="text-[12px] text-muted">No Grok batch yet (only A/B lenders are sent).</p> : (
          <ul className="space-y-1 text-[12px] text-body">
            {d.run.grok.map((b) => <li key={b.runId}>{b.lenders} lenders · {b.mode} · <b>{b.status.replace('_', ' ')}</b>{b.error ? ` · ${b.error}` : ''}</li>)}
          </ul>
        )}
        {d.files?.['grok-job.txt'] && <Button variant="small" href={api.lenderFileUrl(id, 'grok-job.txt')}><Download size={12} aria-hidden /> Grok prompt</Button>}
        {waiting && (
          <div className="space-y-2">
            <textarea className={`${inputClass} h-24 font-mono text-[11px]`} value={answer} onChange={(e) => setAnswer(e.target.value)}
              placeholder='Paste the JSON answer from Grok: { "runId": "...", "summary": "...", "items": [...] }' />
            <Button variant="small" loading={busy} disabled={!answer.trim()} onClick={importAnswer}>Import answer</Button>
          </div>
        )}
        {msg && <p className="text-[12px] text-body">{msg}</p>}
      </div>
    </div>
  )
}

const SPEND_LABEL = { claude: 'Claude', dataforseo: 'DataForSEO', millionverifier: 'MillionVerifier' }

/** What a run spent on paid APIs (limits: admin portal > Paid APIs). */
function RunSpend({ spend }) {
  const rows = Object.entries(spend || {}).filter(([, v]) => v && (v.calls || v.cached || v.skipped))
  if (!rows.length) return <span className="font-mono text-xs text-muted">—</span>
  const usd = rows.reduce((t, [, v]) => t + (v.costUsd || 0), 0)
  const checks = spend.millionverifier?.calls || 0
  const tip = rows.map(([p, v]) => [
    `${SPEND_LABEL[p] || p}: ${v.calls} calls`,
    v.costUsd ? `US$${v.costUsd.toFixed(3)}` : null,
    v.cached ? `${v.cached} reused (not bought again)` : null,
    v.skipped ? `${v.skipped} stopped by a limit` : null,
  ].filter(Boolean).join(', ')).join('\n')
  const skipped = rows.some(([, v]) => v.skipped)
  return (
    <div className="font-mono text-xs" title={tip}>
      <div className="text-ink">US${usd.toFixed(2)}</div>
      <div className={`text-[10px] ${skipped ? 'text-warn' : 'text-muted'}`}>{checks ? `${num(checks)} email checks` : 'no email checks'}{skipped ? ' · limit hit' : ''}</div>
    </div>
  )
}
