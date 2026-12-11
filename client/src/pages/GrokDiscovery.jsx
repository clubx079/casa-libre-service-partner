import { useCallback, useEffect, useState } from 'react'
import { Badge, Button, ErrorBanner, Field, inputClass } from '../ui.jsx'
import { dateTime, num } from '../format.js'

// "Find new lenders with Grok": a discovery job for the Grok bot (X posts like "just funded" / "now lending in <state>"
// and open-web searches for thin states and cities). New lenders join the next lender run for their state; lenders
// already in the list get the dated posts added to their research. Manual mode = copy the job into Grok by hand.

const STATUS = { sent: ['info', 'waiting for the bot'], waiting_manual: ['warn', 'paste the answer'], done: ['ok', 'done'], failed: ['bad', 'failed'] }
const LENDER_STATUS = { new: ['ok', 'new - next run'], picked: ['info', 'in a run'], known: ['neutral', 'already a lead'], repeat: ['neutral', 'seen before'] }

function RunDetail({ api, id, onChanged }) {
  const [d, setD] = useState(null)
  const [answer, setAnswer] = useState('')
  const [msg, setMsg] = useState(null)
  const [busy, setBusy] = useState(false)
  const load = useCallback(() => { api.grokDiscoveryRun(id).then(setD).catch((e) => setMsg(e.message)) }, [api, id])
  useEffect(() => { load() }, [load])
  if (!d) return <p className="text-[12px] text-muted">{msg || 'Loading…'}</p>

  const importAnswer = async () => {
    setBusy(true); setMsg(null)
    try {
      const r = await api.grokDiscoveryImport(id, answer)
      setMsg(`Saved: ${r.new} new lenders, ${r.known} already in your list (${r.evidenceAdded} dated posts), ${r.rejected} left out.`)
      setAnswer(''); load(); onChanged()
    } catch (e) { setMsg(e.message) } finally { setBusy(false) }
  }
  const copy = () => navigator.clipboard?.writeText(d.prompt || '').then(() => setMsg('Copied. Paste it into Grok, then paste its JSON answer below.')).catch(() => {})

  return (
    <div className="mt-2 space-y-3 rounded-[12px] border border-line bg-bone p-3">
      {d.status === 'waiting_manual' && (
        <>
          <div className="flex items-center gap-2">
            <span className="text-[12px] text-body">1. Copy this job into Grok.</span>
            <Button variant="small" onClick={copy}>Copy job</Button>
          </div>
          <textarea readOnly className={`${inputClass} font-mono text-[11px]`} rows={6} value={d.prompt || ''} />
          <span className="block text-[12px] text-body">2. Paste Grok's JSON answer here.</span>
          <textarea className={`${inputClass} font-mono text-[11px]`} rows={4} value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder='{ "runId": "...", "summary": "...", "items": [ ... ] }' />
          <Button variant="small" loading={busy} disabled={!answer.trim()} onClick={importAnswer}>Save answer</Button>
        </>
      )}
      {d.error && <ErrorBanner>{d.error}</ErrorBanner>}
      {d.summary && <p className="text-[12px] text-muted">Bot summary: {d.summary}</p>}
      {d.lenders?.length > 0 && (
        <ul className="divide-y divide-line text-[12px]">
          {d.lenders.map((l) => {
            const [tone, text] = LENDER_STATUS[l.status] || ['neutral', l.status]
            const e = l.evidence?.[0]
            return (
              <li key={l.seq} className="py-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <b className="text-ink">{l.company}</b>
                  <Badge tone={tone}>{text}</Badge>
                  {l.website && <a href={l.website} target="_blank" rel="noopener noreferrer" className="text-info underline underline-offset-2">{l.domain}</a>}
                  <span className="text-muted">{[l.hqCity, l.hqState].filter(Boolean).join(', ')}</span>
                  {l.matchedBy && <span className="text-muted">matched by {l.matchedBy}</span>}
                </div>
                {e && <div className="text-body">{e.date}: "{e.text}" <a href={e.url} target="_blank" rel="noopener noreferrer" className="text-info underline underline-offset-2">[post]</a>{l.evidence.length > 1 ? <span className="text-muted"> +{l.evidence.length - 1} more</span> : null}</div>}
                {!e && l.sourceUrl && <div><a href={l.sourceUrl} target="_blank" rel="noopener noreferrer" className="text-info underline underline-offset-2">[where found]</a></div>}
              </li>
            )
          })}
        </ul>
      )}
      {d.rejected?.length > 0 && (
        <details className="text-[12px] text-muted">
          <summary className="cursor-pointer">{d.rejected.length} answers left out</summary>
          <ul className="ml-4 mt-1 list-disc">{d.rejected.map((r, i) => <li key={i}>{r.company || '?'}: {r.reason}</li>)}</ul>
        </details>
      )}
      {msg && <p className="text-[12px] text-body">{msg}</p>}
    </div>
  )
}

export default function GrokDiscovery({ api }) {
  const [info, setInfo] = useState(null)
  const [form, setForm] = useState({ states: 'MS, WV, DE', cities: '', sinceDays: '7', mode: 'auto' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [open, setOpen] = useState(null)
  const load = useCallback(() => { api.grokDiscovery().then((d) => { setInfo(d); setError(null) }).catch((e) => setError(e.message)) }, [api])
  useEffect(() => { load() }, [load])
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value })

  const start = async (e) => {
    e.preventDefault()
    setBusy(true); setError(null)
    try {
      const run = await api.startGrokDiscovery({ ...form, sinceDays: Number(form.sinceDays) })
      load(); setOpen(run.id)
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }

  return (
    <div>
      <p className="text-[12px] text-muted">
        The Grok bot looks on X and the open web for small lenders posting new deals ("just funded", "now lending in ...") in the chosen days.
        New lenders join the next lender run for their state; lenders already in your list get the dated posts added to their research.
        Every fact needs a source link; nothing is sent to the lenders.
      </p>
      <form onSubmit={start} className="mt-3 grid gap-3 md:grid-cols-2">
        <Field label="States" hint={info?.thinStates ? <button type="button" className="underline" onClick={() => setForm({ ...form, states: info.thinStates.join(', ') })}>Use the thin states ({info.thinStates.join(', ')})</button> : null}>
          <input className={inputClass} value={form.states} onChange={set('states')} placeholder="MS, WV" />
        </Field>
        <Field label="Cities (optional)" hint="Separate with ;">
          <input className={inputClass} value={form.cities} onChange={set('cities')} placeholder="Boise, ID; Missoula, MT" />
        </Field>
        <Field label="Posts from the last">
          <select className={inputClass} value={form.sinceDays} onChange={set('sinceDays')}>
            {[7, 14, 30].map((n) => <option key={n} value={n}>{n} days</option>)}
          </select>
        </Field>
        <Field label="How">
          <select className={inputClass} value={form.mode} onChange={set('mode')}>
            <option value="auto">{info?.mode === 'webhook' ? 'Send to the Grok bot' : 'Automatic (the bot is not set up: written for pasting)'}</option>
            <option value="manual">Write the job for pasting into Grok</option>
          </select>
        </Field>
        <div className="md:col-span-2">
          <Button variant="primary" type="submit" loading={busy}>Find new lenders</Button>
          {info && <span className="ml-3 text-[12px] text-muted">{num(info.pending)} new lenders waiting for the next run</span>}
        </div>
      </form>
      {error && <div className="mt-3"><ErrorBanner>{error}</ErrorBanner></div>}

      {info?.runs?.length > 0 && (
        <div className="mt-5">
          <h3 className="mb-2 border-b border-line pb-1 text-[11px] font-bold uppercase tracking-wider text-ink">Recent searches</h3>
          <ul className="space-y-2">
            {info.runs.map((r) => {
              const [tone, text] = STATUS[r.status] || ['neutral', r.status]
              const s = r.stats || {}
              return (
                <li key={r.id}>
                  <button type="button" className="flex w-full flex-wrap items-center gap-2 text-left text-[12px]" onClick={() => setOpen(open === r.id ? null : r.id)}>
                    <Badge tone={tone}>{text}</Badge>
                    <span className="text-ink">{[...r.states, ...r.cities].join(', ') || 'searches'}</span>
                    <span className="text-muted">last {r.sinceDays} days - {dateTime(r.createdAt)}</span>
                    {r.status === 'done' && <span className="ml-auto text-muted">{num(s.new || 0)} new, {num(s.known || 0)} known, {num(s.rejected || 0)} left out</span>}
                  </button>
                  {open === r.id && <RunDetail api={api} id={r.id} onChanged={load} />}
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </div>
  )
}
