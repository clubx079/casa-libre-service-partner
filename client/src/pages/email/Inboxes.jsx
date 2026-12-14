import { useState } from 'react'
import { Inbox } from 'lucide-react'
import { Button, Card, Empty, Page, StatTile } from '../../ui.jsx'
import { dateTime, num } from '../../format.js'
import { TableCard } from './shared.jsx'
import { cellClass, rowClass } from './model.js'
import { AccountStatus, InboxDetail, LiveNote, NotConnected, Score, SettingsModal, WarmupBadge, incrementText } from './instantly.jsx'

// Inboxes: every mailbox connected in Instantly, live (warm-up state, health, daily warm-up emails) with the
// controls the owner needs: warm-up on/off, warm-up settings, pause/resume. Instantly is used for warm-up only.

// Warm-up emails sent per inbox per day (last 7 days, Instantly's UTC days), then the totals since warm-up began.
const dayLabel = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })

function ByDay({ accounts }) {
  const today = new Date().toISOString().slice(0, 10)
  const dates = [...new Set(accounts.flatMap((a) => a.warmup.daily.map((d) => d.date)))].sort().slice(-7)
  if (!dates.length) return null
  const total = (k) => accounts.reduce((t, a) => t + (a.warmup.totals[k] || 0), 0)
  const dayTotal = (date) => accounts.reduce((t, a) => t + (a.warmup.daily.find((d) => d.date === date)?.sent || 0), 0)
  const right = `${cellClass} text-right font-mono text-xs`
  return (
    <div className="space-y-2">
      <h2 className="text-[13px] font-semibold text-ink">Warm-up emails by day</h2>
      <TableCard minWidth={760}
        head={['Inbox', ...dates.map((d) => [d === today ? `${dayLabel(d)} (so far)` : dayLabel(d), true]), ['Total sent', true], ['Landed in inbox', true], ['Spam', true], ['Received', true], ['Health', true]]}>
        {accounts.map((a) => {
          const w = a.warmup
          return (
            <tr key={a.email} className={rowClass}>
              <td className={`${cellClass} font-mono text-[12px] text-ink`}>{a.email}</td>
              {dates.map((date) => {
                const d = w.daily.find((x) => x.date === date)
                return (
                  <td key={date} className={right} title={d ? `${d.sent} sent · ${d.inbox} inbox · ${d.spam} spam · ${d.received} received` : 'nothing that day'}>
                    {d ? num(d.sent) : <span className="text-muted">—</span>}
                  </td>
                )
              })}
              <td className={right}>{num(w.totals.sent)}</td>
              <td className={right}>{num(w.totals.inbox)}</td>
              <td className={right}><span className={w.totals.spam ? 'text-bad' : ''}>{num(w.totals.spam)}</span></td>
              <td className={right}>{num(w.totals.received)}</td>
              <td className={right}>{w.totals.sent && w.score != null ? `${w.score}%` : <span className="text-muted">{w.on ? 'starting' : 'off'}</span>}</td>
            </tr>
          )
        })}
        <tr className="border-t border-line bg-bone/60 font-semibold">
          <td className={`${cellClass} text-[12px] text-ink`}>All inboxes</td>
          {dates.map((date) => <td key={date} className={right}>{num(dayTotal(date))}</td>)}
          <td className={right}>{num(total('sent'))}</td>
          <td className={right}>{num(total('inbox'))}</td>
          <td className={right}><span className={total('spam') ? 'text-bad' : ''}>{num(total('spam'))}</span></td>
          <td className={right}>{num(total('received'))}</td>
          <td className={right} />
        </tr>
      </TableCard>
      <p className="text-[10px] text-muted">Sent = warm-up emails each inbox sent that day (hover a number for inbox / spam / received). Received = warm-up emails other inboxes in Instantly's warm-up network sent to ours. Days are UTC, as Instantly counts them.</p>
    </div>
  )
}

export default function Inboxes({ state, base, api, canEdit, live }) {
  const { data, error, loading, reload } = live
  const [open, setOpen] = useState(null) // inbox detail
  const [editing, setEditing] = useState(null) // list of inboxes for the settings window
  const [picked, setPicked] = useState([])
  const [busy, setBusy] = useState(null)
  const [actionError, setActionError] = useState(null)

  const accounts = data?.accounts || []
  const s = data?.summary
  const toggle = (email) => setPicked((p) => (p.includes(email) ? p.filter((e) => e !== email) : [...p, email]))
  const pickedAccounts = accounts.filter((a) => picked.includes(a.email))

  const run = async (label, fn, confirmText) => {
    if (confirmText && !confirm(confirmText)) return
    setBusy(label); setActionError(null)
    try { await fn(); await reload(true) } catch (e) { setActionError(e.message) } finally { setBusy(null) }
  }
  const warmup = (list, on) => run(`warmup-${on}`, () => api.instantlyWarmup(list.map((a) => a.email), on),
    `${on ? 'Turn ON' : 'Turn OFF'} warm-up in Instantly for:\n${list.map((a) => a.email).join('\n')}${on ? '\n\nWarm-up emails start after the next 00:00 UTC.' : '\n\nThe health score falls back to 0 after 7 days without warm-up.'}`)
  const action = (a, act, text) => run(`${act}-${a.email}`, () => api.instantlyAction(a.email, act), text)

  return (
    <Page title="Inboxes" subtitle="Our Google Workspace inboxes, warmed up in Instantly. Campaign email is sent from our own system.">
      <NotConnected data={data} error={error} />
      {actionError && <div role="alert" className="rounded-[14px] border border-bad/30 bg-bad-bg px-4 py-3 text-[12.5px] text-bad">{actionError}</div>}

      {data?.configured && (
        <>
          <Card title="Warm-up" note={<LiveNote data={data} loading={loading} onRefresh={reload} />}>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <StatTile label="Inboxes" value={num(s.total)} sub={`${num(s.active)} active · ${num(s.paused)} paused · ${num(s.errors)} with errors`} />
              <StatTile label="Warming up" value={num(s.warming)} sub={s.warmupOff ? `${num(s.warmupOff)} with warm-up off` : 'All inboxes are warming up'} />
              <StatTile label="Average health" value={s.avgScore == null ? '—' : `${s.avgScore}%`} sub={s.lowScore ? `${num(s.lowScore)} below 90%` : 'Aim for 90% or more'} />
              <StatTile label="Warm-up emails, 7 days" value={num(s.last7.sent)}
                sub={s.last7.sent ? `${num(s.last7.inbox)} inbox · ${num(s.last7.spam)} spam · ${num(accounts.reduce((t, a) => t + (a.warmup.last7.received || 0), 0))} received` : 'None sent yet'} />
            </div>
          </Card>

          {canEdit && accounts.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-[12px]">
              <span className="text-secondary">{picked.length ? `${picked.length} selected:` : 'Select inboxes to change several at once.'}</span>
              {picked.length > 0 && (
                <>
                  <Button variant="small" loading={busy === 'warmup-true'} onClick={() => warmup(pickedAccounts, true)}>Turn warm-up on</Button>
                  <Button variant="small" loading={busy === 'warmup-false'} onClick={() => warmup(pickedAccounts, false)}>Turn warm-up off</Button>
                  <Button variant="small" onClick={() => setEditing(pickedAccounts)}>Warm-up settings</Button>
                  <Button variant="small" onClick={() => setPicked([])}>Clear</Button>
                </>
              )}
            </div>
          )}

          <TableCard minWidth={1180}
            head={[canEdit ? '' : null, 'Inbox', 'Mailbox', 'Warm-up', ['Health', true], ['Days', true], ['Sent 7d', true], ['Inbox / spam 7d', true], 'Settings', ['Actions', true]].filter((h) => h !== null)}
            empty={accounts.length === 0 && (
              <Empty icon={Inbox} title="No inboxes in Instantly yet"
                hint="Connect a Google Workspace inbox in Instantly (Add or Buy Accounts, Connect existing). It shows here within two minutes." />
            )}>
            {accounts.map((a) => {
              const w = a.warmup
              return (
                <tr key={a.email} className={`${rowClass} cursor-pointer`} onClick={(e) => { if (!e.target.closest('button, input, a')) setOpen(a) }}>
                  {canEdit && (
                    <td className={cellClass}><input type="checkbox" aria-label={`Select ${a.email}`} checked={picked.includes(a.email)} onChange={() => toggle(a.email)} /></td>
                  )}
                  <td className={`${cellClass} max-w-[300px]`}>
                    <div className="font-mono text-[12px] font-medium text-ink">{a.email}</div>
                    <div className="text-[11px] text-muted">{[a.name, a.provider].filter(Boolean).join(' · ')}</div>
                    {a.status.message && <div className="mt-0.5 text-[11px] text-bad">{a.status.message}</div>}
                  </td>
                  <td className={cellClass}><AccountStatus s={a.status} /></td>
                  <td className={cellClass}><WarmupBadge w={w} /></td>
                  <td className={`${cellClass} text-right`}><Score w={w} /></td>
                  <td className={`${cellClass} text-right font-mono text-xs`}>{w.days == null ? '—' : num(w.days)}</td>
                  <td className={`${cellClass} text-right font-mono text-xs`}>{num(w.last7.sent)}</td>
                  <td className={`${cellClass} text-right font-mono text-xs`}>{num(w.last7.inbox)} / <span className={w.last7.spam ? 'text-bad' : ''}>{num(w.last7.spam)}</span></td>
                  <td className={`${cellClass} text-[11px] text-secondary`}>
                    {a.settings.limit == null ? 'Instantly default' : `${a.settings.limit} a day · ${incrementText(a.settings.increment)} · ${a.settings.replyRatePct ?? '—'}% replies`}
                  </td>
                  <td className={cellClass}>
                    <div className="flex justify-end gap-1.5">
                      <Button variant="small" onClick={() => setOpen(a)}>Details</Button>
                      {canEdit && (
                        <>
                          {w.on
                            ? <Button variant="small" loading={busy === 'warmup-false'} onClick={() => warmup([a], false)}>Warm-up off</Button>
                            : <Button variant="small" loading={busy === 'warmup-true'} onClick={() => warmup([a], true)} disabled={a.status.code !== 1}>Warm-up on</Button>}
                          <Button variant="small" onClick={() => setEditing([a])}>Settings</Button>
                          {a.status.code === 2
                            ? <Button variant="small" loading={busy === `resume-${a.email}`} onClick={() => action(a, 'resume')}>Resume</Button>
                            : <Button variant="small" loading={busy === `pause-${a.email}`} onClick={() => action(a, 'pause', `Pause ${a.email} in Instantly? Warm-up stops while it is paused.`)}>Pause</Button>}
                          {Number(a.status.code) < 0 && <Button variant="small" loading={busy === `mark-fixed-${a.email}`} onClick={() => action(a, 'mark-fixed', `Mark ${a.email} as fixed in Instantly? Do this only after the cause (password, DNS, Google sign-in) is fixed.`)}>Mark fixed</Button>}
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              )
            })}
          </TableCard>
          {accounts.length > 0 && <ByDay accounts={accounts} />}
          <p className="text-[10px] text-muted">
            Health = Instantly's warm-up health score: warm-up emails that landed in the inbox over the last 7 days. Warm up for 2+ weeks and reach 90%+ before campaigns. Health per domain is on the Domains page.
            {!canEdit && ' Only the workspace admin can change warm-up.'} Last update {data.fetchedAt ? dateTime(data.fetchedAt) : '—'}.
          </p>
        </>
      )}


      {open && <InboxDetail a={accounts.find((x) => x.email === open.email) || open} canEdit={canEdit} onClose={() => setOpen(null)}
        onSettings={() => { setEditing([open]); setOpen(null) }} />}
      {editing && <SettingsModal accounts={editing} meta={data?.settings} api={api} onClose={() => setEditing(null)}
        onDone={async () => { setEditing(null); setPicked([]); await reload(true) }} />}
    </Page>
  )
}
