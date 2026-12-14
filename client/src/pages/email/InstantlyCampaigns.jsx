import { Fragment, useCallback, useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { Badge, Button } from '../../ui.jsx'
import { dateTime, num } from '../../format.js'
import { TableCard } from './shared.jsx'
import { cellClass, rowClass } from './model.js'

// Campaigns that exist in Instantly, read-only (server/src/instantly GET /campaigns). Nothing here creates, edits
// or launches a campaign: Lead Gen only shows what Instantly holds and what it sent.
export default function InstantlyCampaigns({ api }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(false)
  const [open, setOpen] = useState(null) // campaign id
  const [emails, setEmails] = useState({}) // id -> { list, error }

  const load = useCallback(async (force) => {
    if (!api?.instantlyCampaigns) return
    setLoading(true)
    try {
      const d = await api.instantlyCampaigns(force)
      setData(d); setError(null)
    } catch (e) { setError(e.message) } finally { setLoading(false) }
  }, [api])
  useEffect(() => { load(false) }, [load])

  const toggle = async (c) => {
    if (open === c.id) { setOpen(null); return }
    setOpen(c.id)
    if (emails[c.id]) return
    try {
      const r = await api.instantlyCampaignEmails(c.id)
      setEmails((m) => ({ ...m, [c.id]: { list: r.emails || [] } }))
    } catch (e) { setEmails((m) => ({ ...m, [c.id]: { list: [], error: e.message } })) }
  }

  if (data && data.configured === false) return null
  const list = data?.campaigns || []

  return (
    <section className="mt-8">
      <div className="mb-3 flex items-end justify-between gap-4">
        <div>
          <h2 className="text-[15px] font-semibold text-ink">Campaigns in Instantly</h2>
          <p className="mt-0.5 text-[12px] text-body">Shown read-only: what each campaign is, which inbox sends it and what it sent. Click a campaign to see its emails.</p>
        </div>
        <Button variant="small" onClick={() => load(true)} loading={loading}><RefreshCw size={13} aria-hidden /> Refresh</Button>
      </div>
      {error && <p className="mb-3 rounded-[12px] bg-bad-bg px-4 py-2.5 text-[12px] text-bad">{error}</p>}
      <TableCard minWidth={960} head={['Campaign', 'Sends from', 'Status', ['Recipients', true], ['Sent', true], ['Replies', true], ['Bounced', true], 'Created']}
        empty={data && !list.length && (
          <p className="px-5 py-6 text-[13px] text-body">No campaigns in Instantly.</p>
        )}>
        {!data && !error && (
          <tr><td colSpan={8} className={`${cellClass} text-[12px] text-muted`}>Loading…</td></tr>
        )}
        {list.map((c) => (
          <Fragment key={c.id}>
            <tr className={`${rowClass} cursor-pointer`} onClick={() => toggle(c)}>
              <td className={cellClass}>
                <div className="text-[13px] font-medium text-ink">{c.name}</div>
                <div className="mt-0.5 text-[11px] text-muted">
                  {c.subject ? `"${c.subject}"` : 'No subject'} · {num(c.steps)} step{c.steps === 1 ? '' : 's'}
                  {c.tracking.textOnly ? ' · plain text' : ''}{c.tracking.opens ? ' · open tracking on' : ' · no open tracking'}
                </div>
              </td>
              <td className={`${cellClass} font-mono text-xs text-body`}>{c.from.join(', ') || '—'}</td>
              <td className={cellClass}><Badge tone={c.statusTone}>{c.status}</Badge></td>
              <td className={`${cellClass} text-right font-mono text-xs`}>{num(c.leads)}</td>
              <td className={`${cellClass} text-right font-mono text-xs`}>{num(c.sent)}</td>
              <td className={`${cellClass} text-right font-mono text-xs`}>{num(c.replies)}</td>
              <td className={`${cellClass} text-right font-mono text-xs`}>{num(c.bounced)}</td>
              <td className={`${cellClass} font-mono text-xs text-body`}>{dateTime(c.createdAt)}</td>
            </tr>
            {open === c.id && (
              <tr className="border-b border-line bg-bone">
                <td colSpan={8} className="px-4 py-3">
                  {!emails[c.id] && <p className="text-[12px] text-muted">Loading emails…</p>}
                  {emails[c.id]?.error && <p className="text-[12px] text-bad">{emails[c.id].error}</p>}
                  {emails[c.id] && !emails[c.id].error && !emails[c.id].list.length && <p className="text-[12px] text-body">Nothing sent yet.</p>}
                  {emails[c.id]?.list?.length > 0 && (
                    <table className="w-full text-left text-[12px]">
                      <thead className="text-[10px] font-semibold uppercase tracking-wider text-muted">
                        <tr><th className="py-1.5 pr-4">When</th><th className="py-1.5 pr-4">From</th><th className="py-1.5 pr-4">To</th><th className="py-1.5 pr-4">Subject</th><th className="py-1.5">Type</th></tr>
                      </thead>
                      <tbody>
                        {emails[c.id].list.map((e) => (
                          <tr key={e.id} className="border-t border-line">
                            <td className="py-1.5 pr-4 font-mono text-xs">{dateTime(e.sentAt)}</td>
                            <td className="py-1.5 pr-4 font-mono text-xs">{e.from || '—'}</td>
                            <td className="py-1.5 pr-4 font-mono text-xs">{e.to || '—'}</td>
                            <td className="py-1.5 pr-4">{e.subject || '—'}</td>
                            <td className="py-1.5">{e.kind}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </td>
              </tr>
            )}
          </Fragment>
        ))}
      </TableCard>
      {data?.fetchedAt && <p className="mt-2 text-[11px] text-muted">From Instantly, {dateTime(data.fetchedAt)}.</p>}
    </section>
  )
}
