import { useCallback, useEffect, useState } from 'react'
import { Download, FileText, Landmark } from 'lucide-react'
import { Badge, Button, Card, Empty, ErrorBanner, Field, inputClass, Page } from '../ui.jsx'
import { JobStatus } from '../status.jsx'
import { dateTime, duration, num } from '../format.js'

// Lender lead engine runs (private / hard-money / DSCR lenders). Each run writes leads.csv (Aerophone columns
// first), leads.json and report.md on the server under runs/<workspace>/<date>-<name>/, and when it ends its
// lenders are saved to the Lead Finder DB (Lender leads page).

const GROK_MODES = [
  ['auto', 'Bot if connected, else prompt file'],
  ['manual', 'Prompt file only'],
  ['off', 'Skip Grok'],
]

export default function Lenders({ api }) {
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
    <Page title="Lender runs" subtitle="Small private, hard-money and DSCR lenders: owner, contacts, ads and reviews, graded A/B/C.">
      {error && <ErrorBanner>{error}</ErrorBanner>}
      <StartRun api={api} defaults={data?.defaults} onStarted={load} />
      <div className="overflow-hidden rounded-[14px] border border-line bg-card">
        {jobs == null ? (
          <p className="px-5 py-4 text-[12px] text-muted">Loading…</p>
        ) : jobs.length === 0 ? (
          <Empty icon={Landmark} title="No lender runs yet" hint="Start a run above. A run of 60 lenders takes a few hours." />
        ) : (
          <div className="cl-scroll overflow-x-auto">
            <table className="w-full min-w-[820px] text-left">
              <thead className="border-b border-line bg-bone">
                <tr className="text-[10px] font-semibold uppercase tracking-wider text-muted">
                  <th className="px-4 py-2.5">Run</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5 text-right">Kept</th>
                  <th className="px-4 py-2.5 text-right">A / B / C</th>
                  <th className="px-4 py-2.5 text-right">With owner</th>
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
                          {j.options?.onlyGold ? 'gold set' : (j.options?.states || []).join(', ')} · limit {num(j.options?.limit)}{j.options?.from ? ` · from ${j.options.from}` : ''}{s.elapsedMs ? ` · ${duration(s.elapsedMs)}` : ''}
                        </div>
                      </td>
                      <td className="px-4 py-3"><JobStatus status={j.status} />{s.stage && j.status === 'running' && <span className="ml-2 text-[11px] text-muted">{s.stage}</span>}</td>
                      <td className="px-4 py-3 text-right font-mono text-xs">{num(s.kept)} <span className="text-muted">({num(s.blocked)} blocked)</span></td>
                      <td className="px-4 py-3 text-right font-mono text-xs">{num(s.gradeA)} / {num(s.gradeB)} / {num(s.gradeC)}</td>
                      <td className="px-4 py-3 text-right font-mono text-xs">{num(s.withDecisionMaker)}</td>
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
                        <td colSpan={7} className="px-4 py-4"><RunDetail api={api} id={j.id} onChanged={load} /></td>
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

function StartRun({ api, defaults, onStarted }) {
  const [form, setForm] = useState({ name: '', states: 'FL, TX', limit: '', grokMode: 'auto', onlyGold: false, grokDiscover: false })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value })

  const submit = async (e) => {
    e.preventDefault()
    setBusy(true); setError(null)
    try {
      await api.createLenderJob({ ...form, limit: Number(form.limit) || defaults?.limit })
      setForm({ ...form, name: '' })
      onStarted()
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }

  return (
    <Card title="Start a run" note="Runs one at a time with other searches. Same name on the same day resumes the run.">
      <form onSubmit={submit} className="grid gap-4 md:grid-cols-5 md:items-end">
        <Field label="Name"><input className={inputClass} value={form.name} onChange={set('name')} placeholder="friday" required /></Field>
        <Field label="States"><input className={inputClass} value={form.states} onChange={set('states')} placeholder="FL, TX" disabled={form.onlyGold} /></Field>
        <Field label="Lenders"><input className={inputClass} type="number" min="1" max="1000" value={form.limit} onChange={set('limit')} placeholder={String(defaults?.limit || 60)} /></Field>
        <Field label="Grok check">
          <select className={inputClass} value={form.grokMode} onChange={set('grokMode')}>
            {GROK_MODES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </Field>
        <div className="flex flex-col gap-2">
          <label className="flex items-center gap-2 text-[12px] text-body">
            <input type="checkbox" checked={form.onlyGold} onChange={set('onlyGold')} /> Gold set only (accuracy check)
          </label>
          <label className="flex items-center gap-2 text-[12px] text-body" title="Sends a 'find new lenders' job for these states to the Grok bot (X posts and web, last 7 days). New lenders it finds join the next run.">
            <input type="checkbox" checked={form.grokDiscover} onChange={set('grokDiscover')} disabled={form.onlyGold || form.grokMode === 'off'} /> Also ask Grok for new lenders
          </label>
          <Button variant="primary" type="submit" loading={busy}>Start run</Button>
        </div>
      </form>
      {error && <div className="mt-3"><ErrorBanner>{error}</ErrorBanner></div>}
    </Card>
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
