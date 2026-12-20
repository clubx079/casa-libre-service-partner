import { useEffect, useMemo, useState } from 'react'
import { BarChart3, RefreshCw } from 'lucide-react'
import { Badge, Button, Card, Empty, ErrorBanner, Page, StatTile, Tab } from '../../ui.jsx'
import { dateTime, num } from '../../format.js'
import { TableCard } from './shared.jsx'

// Results: the real campaigns sent by our own sender (made by the Casa-Libre admin or AiroLend through
// Connected apps), with opens, clicks and replies and their rates, plus every email sent (tests included,
// marked "Test"). Opens, clicks and replies are out of delivered emails; bounces out of sent; tests never count.
// Read only. Refreshes every 30 seconds.

const LIMIT = 50
const STATUS_TONE = { sent: 'info', delivered: 'info', opened: 'success', clicked: 'success', replied: 'success', bounced: 'danger', failed: 'danger', test: 'neutral' }
const CAMPAIGN_TONE = { draft: 'neutral', active: 'success', paused: 'warning', finished: 'info', archived: 'neutral' }
const rateText = (r) => (r == null ? '—' : `${r}%`)
const withRate = (n, r) => (r == null ? num(n) : `${num(n)} (${r}%)`)

const FILTERS = [
  ['all', 'Every email', {}],
  ['real', 'Campaign emails', { test: 'hide' }],
  ['opened', 'Opened', { opened: '1' }],
  ['clicked', 'Clicked', { clicked: '1' }],
  ['tests', 'Tests', { test: 'only' }],
]

export default function Results({ api }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(false)
  const load = async () => {
    setLoading(true)
    try { setData(await api.emailResults()); setError(null) } catch (e) { setError(e.message) } finally { setLoading(false) }
  }
  useEffect(() => { load(); const t = setInterval(load, 30000); return () => clearInterval(t) }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const t = data?.totals
  const campaigns = data?.campaigns || []
  return (
    <Page title="Results" subtitle="Campaigns sent by our own sender, with open, click and reply rates. Rates are out of delivered emails; test emails are not counted."
      actions={<Button onClick={load} loading={loading}><RefreshCw size={14} aria-hidden /> Refresh</Button>}>
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {data?.dbSetup && data.dbSetup !== 'ready' && <ErrorBanner>{data.dbSetup}</ErrorBanner>}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
        <StatTile label="Sent" value={num(t?.sent)} />
        <StatTile label="Delivered" value={num(t?.delivered)} />
        <StatTile label="Opened" value={num(t?.opened)} sub={`Open rate ${rateText(t?.openRate)}`} />
        <StatTile label="Clicked" value={num(t?.clicked)} sub={`Click rate ${rateText(t?.clickRate)}`} />
        <StatTile label="Replied" value={num(t?.replied)} sub={`Reply rate ${rateText(t?.replyRate)}`} />
        <StatTile label="Bounced" value={num(t?.bounced)} sub={`Bounce rate ${rateText(t?.bounceRate)}`} />
        <StatTile label="Failed" value={num(t?.failed)} />
      </div>

      <Card title={`Campaigns${data ? ` (${campaigns.length})` : ''}`} note="Campaigns are made in the Casa-Libre admin (Email marketing) or in AiroLend. Nothing is sent while the master Sending switch is off.">
        <TableCard minWidth={980}
          head={['Campaign', 'Status', 'Inboxes', 'Recipients', ['Sent', 1], ['Delivered', 1], ['Opened', 1], ['Clicked', 1], ['Replied', 1], ['Bounced', 1], 'Updated']}
          empty={data && !campaigns.length ? <Empty icon={BarChart3} title="No campaigns yet" hint="Campaigns made in the Casa-Libre admin or AiroLend show here with their open and click rates." /> : null}>
          {campaigns.map((c) => (
            <tr key={c.id} className="border-b border-line last:border-0 text-[13px]">
              <td className="px-4 py-2.5 font-semibold text-ink">{c.name || 'Untitled'}</td>
              <td className="px-4 py-2.5"><Badge tone={CAMPAIGN_TONE[c.status] || 'neutral'}>{c.status}</Badge></td>
              <td className="px-4 py-2.5 text-[12px]">{(c.inboxes || []).join(', ') || '—'}</td>
              <td className="px-4 py-2.5 tabular-nums">{num(c.stats?.recipients)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{num(c.stats?.sent)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{num(c.stats?.delivered)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">{withRate(c.stats?.opened, c.stats?.openRate)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">{withRate(c.stats?.clicked, c.stats?.clickRate)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">{withRate(c.stats?.replied, c.stats?.replyRate)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">{withRate(c.stats?.bounced, c.stats?.bounceRate)}</td>
              <td className="px-4 py-2.5 text-[12px] whitespace-nowrap">{dateTime(c.updatedAt)}</td>
            </tr>
          ))}
        </TableCard>
      </Card>

      <SentEmails api={api} campaigns={campaigns} />
    </Page>
  )
}

function SentEmails({ api, campaigns }) {
  const [filter, setFilter] = useState('all')
  const [campaign, setCampaign] = useState('')
  const [offset, setOffset] = useState(0)
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const query = useMemo(() => {
    const q = { limit: String(LIMIT), offset: String(offset), ...FILTERS.find((f) => f[0] === filter)[2] }
    if (campaign) q.campaign = campaign
    return q
  }, [filter, campaign, offset])
  useEffect(() => {
    let live = true
    const load = () => api.emailSent(query).then((d) => { if (live) { setData(d); setError(null) } }, (e) => { if (live) setError(e.message) })
    load()
    const t = setInterval(load, 30000)
    return () => { live = false; clearInterval(t) }
  }, [query]) // eslint-disable-line react-hooks/exhaustive-deps

  const entries = data?.entries || []
  return (
    <Card title={`Sent emails${data?.total != null ? ` (${num(data.total)})` : ''}`} note="Every email our sender sent, newest first. Opened and Clicked show the first time it happened."
      action={(
        <select value={campaign} onChange={(e) => { setCampaign(e.target.value); setOffset(0) }} className="rounded-input border border-line bg-card px-3 py-1.5 text-[13px]">
          <option value="">Every campaign</option>
          {campaigns.map((c) => <option key={c.id} value={c.id}>{c.name || 'Untitled'}</option>)}
        </select>
      )}>
      <div className="mb-3 flex flex-wrap gap-2">
        {FILTERS.map(([key, label]) => <Tab key={key} on={filter === key} onClick={() => { setFilter(key); setOffset(0) }}>{label}</Tab>)}
      </div>
      {error && <div className="mb-3"><ErrorBanner>{error}</ErrorBanner></div>}
      <TableCard minWidth={1100}
        head={['Sent', 'From', 'To', 'Campaign', 'Subject', 'Status', 'Opened', 'Clicked', 'Replied', 'Error']}
        empty={data && !entries.length ? <Empty icon={BarChart3} title="Nothing here yet" hint="Emails show here as soon as our sender sends them." /> : null}>
        {entries.map((e) => (
          <tr key={e.id} className="border-b border-line last:border-0 text-[13px]">
            <td className="px-4 py-2.5 text-[12px] whitespace-nowrap">{dateTime(e.sentAt)}</td>
            <td className="px-4 py-2.5 text-[12px]">{e.inbox}</td>
            <td className="px-4 py-2.5 text-[12px] break-all">{e.recipient}</td>
            <td className="px-4 py-2.5 text-[12px]">{e.test ? <Badge tone="neutral">Test</Badge> : (e.campaignName || '—')}</td>
            <td className="max-w-[260px] truncate px-4 py-2.5" title={e.subject}>{e.subject}</td>
            <td className="px-4 py-2.5"><Badge tone={STATUS_TONE[e.status] || 'neutral'}>{e.status}</Badge></td>
            <td className="px-4 py-2.5 text-[12px] whitespace-nowrap">{e.openedAt ? dateTime(e.openedAt) : '—'}</td>
            <td className="px-4 py-2.5 text-[12px] whitespace-nowrap">{e.clickedAt ? dateTime(e.clickedAt) : '—'}</td>
            <td className="px-4 py-2.5 text-[12px] whitespace-nowrap">{e.repliedAt ? dateTime(e.repliedAt) : '—'}</td>
            <td className="px-4 py-2.5 text-[12px] text-err">{e.error || ''}</td>
          </tr>
        ))}
      </TableCard>
      {data && (data.offset > 0 || data.next != null) && (
        <div className="mt-3 flex items-center justify-end gap-2 text-[12px] text-muted">
          <span>{num(data.offset + 1)}–{num(data.offset + entries.length)} of {num(data.total)}</span>
          <Button disabled={!data.offset} onClick={() => setOffset(Math.max(0, offset - LIMIT))}>Newer</Button>
          <Button disabled={data.next == null} onClick={() => setOffset(data.next)}>Older</Button>
        </div>
      )}
    </Card>
  )
}
