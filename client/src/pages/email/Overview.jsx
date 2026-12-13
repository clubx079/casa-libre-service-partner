import { Card, Page, StatTile } from '../../ui.jsx'
import { num } from '../../format.js'
import { pctText, summarize } from './model.js'
import { LiveNote, NotConnected } from './instantly.jsx'

export default function Overview({ state, base, live }) {
  const s = summarize(state)
  const { data, error, loading, reload } = live || {}
  const w = data?.configured ? data.summary : null
  const g = data?.guard
  const { rules } = state
  const t = s.totals

  return (
    <Page title="Email campaigns" subtitle="Cold email from domains and inboxes we own, with warm-up kept on in Instantly.">

      <Card title="Sending totals" note="Our own sending system: not connected yet">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <StatTile label="Total emails sent" value={num(t.sent)} sub={`${num(s.sent)} today · ${num(t.sentWeek)} this week`} />
          <StatTile label="Replies" value={num(t.replies)} sub={`Reply rate ${pctText(s.replyRate, 1)}`} />
          <StatTile label="Interested replies" value={num(t.positive)} sub="Replies marked as interested" />
          <StatTile label="Opens" value={num(t.opens)} sub={`Open rate ${pctText(s.openRate, 1)}`} />
          <StatTile label="Clicks" value={num(t.clicks)} sub={`Click rate ${pctText(s.clickRate, 1)}`} />
          <StatTile label="Bounces" value={num(t.bounces)} sub={`Bounce rate ${pctText(s.totalBounceRate, 1)}`} />
          <StatTile label="Active campaigns" value={num(s.activeCampaigns)} sub={`${num(s.draftCampaigns)} drafts`} />
          <StatTile label="Contacts in lists" value={num(s.contacts)}
            sub={`${num(s.validContacts)} valid · ${num(s.uncheckedContacts)} not checked · ${num(s.suppressed)} suppressed`} />
        </div>
      </Card>

      <NotConnected data={data} error={error} />
      {w && (
        <Card title="Inboxes and warm-up" note={<LiveNote data={data} loading={loading} onRefresh={reload} />}>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <StatTile label="Inboxes in Instantly" value={num(w.total)} sub={`${num(w.active)} active · ${num(w.paused)} paused · ${num(w.errors)} with errors`} />
            <StatTile label="Warming up" value={num(w.warming)} sub={w.warmupOff ? `${num(w.warmupOff)} with warm-up off` : 'Every inbox is warming up'} />
            <StatTile label="Average health" value={w.avgScore == null ? '—' : `${w.avgScore}%`} sub={w.lowScore ? `${num(w.lowScore)} inboxes below 90%` : 'Inbox placement of warm-up emails, 7 days'} />
            <StatTile label="Warm-up emails, 7 days" value={num(w.last7.sent)} sub={w.last7.sent ? `${num(w.last7.inbox)} inbox · ${num(w.last7.spam)} spam` : 'None sent yet'} />
            <StatTile label="Warm-up problems" value={num(w.warmupProblems)} sub="Banned, suspended or spam folder not found" />
            <StatTile label="Outreach domains" value={num(w.domains.length)} sub={w.domains.join(', ') || 'None yet'} />
            <StatTile label="Spam rate (highest)" value={pctText(s.worstSpam)}
              sub={s.overSpam.length ? `${s.overSpam.length} above ${rules.spamPausePct}%` : `Google Postmaster, pause limit ${rules.spamPausePct}%`} />
            <StatTile label="Sent through Instantly, 30 days" value={g?.campaignSent30 == null ? '—' : num(g.campaignSent30)}
              sub={g?.activeCampaigns ? `${num(g.activeCampaigns)} active Instantly campaign(s): should be 0` : 'Should stay 0: Instantly is for warm-up only'} />
          </div>
          <p className="mt-3 text-[11px] text-muted">
            Open <a href={`${base}/email/inboxes`} className="font-semibold text-ink underline underline-offset-2">Inboxes</a> to turn warm-up on or off and change its settings,
            or <a href={`${base}/email/domains`} className="font-semibold text-ink underline underline-offset-2">Domains</a> for the live DNS check.
          </p>
        </Card>
      )}
    </Page>
  )
}
