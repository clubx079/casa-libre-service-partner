import { useMemo, useState } from 'react'
import { Badge, Button } from '../ui.jsx'
import { explainLead, stepCounts } from '../../../server/src/lender/explain.js'
import { scrub } from './LeadSources.jsx'

// Shared by lender leads and business search leads: every data point, then each layer tried in order
// (tool, what happened, source link).

function A({ href, children }) {
  if (!href) return null
  return <a href={href} target="_blank" rel="noopener noreferrer" className="break-all text-info underline underline-offset-2">{children || href}</a>
}

const RESULT_TONE = { confirmed: 'ok', found: 'ok', none: 'neutral', failed: 'bad', blocked: 'bad', skipped: 'warn', rejected: 'warn' }
const RESULT_TEXT = { confirmed: 'confirmed', found: 'found', none: 'nothing', failed: 'failed', blocked: 'blocked', skipped: 'skipped', rejected: 'rejected' }
const OUTCOME_TONE = { confirmed: 'ok', found: 'info', 'not found': 'neutral' }

export default function ResearchTrail({ lender }) {
  const [all, setAll] = useState(false)
  const rows = useMemo(() => explainLead(lender), [lender])
  const anyRebuilt = rows.some((r) => r.rebuilt)
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-2 text-[12px] text-muted">
        <span>Each data point, every layer we tried in order, the tool it used, and what happened.</span>
        <Button variant="small" onClick={() => setAll((v) => !v)}>{all ? 'Collapse all' : 'Expand all'}</Button>
      </div>
      {anyRebuilt && <p className="mb-2 text-[11px] text-muted">Steps marked "rebuilt" come from the saved record (sources and notes) because this lead was researched before the full step-by-step trail was recorded; re-running the lead records every layer.</p>}
      <div className="divide-y divide-line rounded-[12px] border border-line">
        {rows.map((r) => {
          const n = stepCounts(r.steps)
          const summary = Object.entries(n).map(([k, v]) => `${v} ${RESULT_TEXT[k] || k}`).join(', ')
          return (
            <details key={`${r.field}-${all}`} open={all} className="px-3 py-2">
              <summary className="cursor-pointer list-none">
                <div className="flex flex-wrap items-center gap-2 text-[13px]">
                  <b className="text-ink">{r.label}</b>
                  <Badge tone={OUTCOME_TONE[r.outcome]}>{r.outcome}</Badge>
                  <span className="break-all text-body">{r.value || ''}</span>
                  <span className="ml-auto text-[11px] text-muted">{r.steps.length} step{r.steps.length === 1 ? '' : 's'}{summary ? `: ${summary}` : ''}</span>
                </div>
              </summary>
              <ol className="ml-5 mt-2 list-decimal space-y-1.5 text-[12px]">
                {r.steps.map((st, i) => (
                  <li key={i}>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone={RESULT_TONE[st.result] || 'neutral'}>{RESULT_TEXT[st.result] || st.result}</Badge>
                      <span className="font-semibold text-ink">{scrub(st.layer)}</span>
                      {st.tool && <span className="text-muted">via {st.tool}</span>}
                      {st.stage && <span className="text-muted">- stage {st.stage}</span>}
                      {st.rebuilt && <span className="text-[10px] uppercase tracking-wider text-muted">rebuilt</span>}
                    </div>
                    {(st.detail || st.url) && <div className="text-body">{scrub(st.detail)} {st.url && <A href={st.url}>[source]</A>}</div>}
                  </li>
                ))}
              </ol>
            </details>
          )
        })}
      </div>
    </div>
  )
}

