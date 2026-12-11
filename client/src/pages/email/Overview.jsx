import { Card, Page, StatTile } from '../../ui.jsx'
import { num } from '../../format.js'
import { EngineNotice } from './shared.jsx'
import { pctText, summarize } from './model.js'

export default function Overview({ state }) {
  const s = summarize(state)
  const { rules } = state
  const t = s.totals

  return (
    <Page title="Email campaigns" subtitle="Cold email from domains and inboxes we own, with warm-up kept on in Instantly.">
      <EngineNotice />

      <Card title="Sending totals" note="All campaigns, all time">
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

      <Card title="Inboxes and domains" note="Live setup state">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
          <StatTile label="Inboxes connected" value={num(s.connected)} sub={`${num(s.total)} inboxes in total`} />
          <StatTile label="Warming" value={num(s.warming)} sub="Warm-up running in Instantly" />
          <StatTile label="Paused" value={num(s.paused)} sub={s.signin ? `${num(s.signin)} more need sign-in` : 'None need sign-in'} />
          <StatTile label="Sending capacity today" value={num(s.capacity)}
            sub={s.blockedCapacity ? `+${num(s.blockedCapacity)} once sign-in is fixed` : 'Sum of daily limits of active inboxes'} />
          <StatTile label="Spam rate (highest)" value={pctText(s.worstSpam)}
            sub={s.overSpam.length ? `${s.overSpam.length} above ${rules.spamPausePct}%` : `Pause limit ${rules.spamPausePct}%`} />
          <StatTile label="Domains with DNS issues" value={num(s.dnsIssues.length)} sub={`of ${num(state.domains.length)} domains`} />
        </div>
      </Card>
    </Page>
  )
}
