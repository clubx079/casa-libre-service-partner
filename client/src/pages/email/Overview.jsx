import { Circle, CircleCheck } from 'lucide-react'
import { Card, Page, StatTile } from '../../ui.jsx'
import { num } from '../../format.js'
import { EngineNotice, Progress } from './shared.jsx'
import { pctText, summarize } from './model.js'
import { TARGET } from './seed.js'

export default function Overview({ state, update, base }) {
  const s = summarize(state)
  const { rules } = state
  const done = s.steps.filter((x) => x.done).length
  const toggleManual = (key) => update((st) => ({ ...st, setup: { ...st.setup, [key]: !st.setup[key] } }))

  return (
    <Page title="Email campaigns" subtitle="Cold email from domains and inboxes we own, with warm-up kept on in Instantly.">
      <EngineNotice />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatTile label="Inboxes connected" value={num(s.connected)} sub={`${num(s.total)} inboxes in total`} />
        <StatTile label="Warming" value={num(s.warming)} sub="Warm-up running in Instantly" />
        <StatTile label="Paused" value={num(s.paused)} sub={s.signin ? `${num(s.signin)} more need sign-in` : 'None need sign-in'} />
        <StatTile label="Sending capacity today" value={num(s.capacity)}
          sub={s.blockedCapacity ? `+${num(s.blockedCapacity)} once sign-in is fixed` : 'Sum of daily limits of active inboxes'} />
        <StatTile label="Emails sent today" value={num(s.sent)} sub="Stays 0 until sending is connected" />
        <StatTile label="Bounce rate" value={pctText(s.bounceRate, 1)} sub={`${num(s.bounces)} bounces`} />
        <StatTile label="Spam rate (highest)" value={pctText(s.worstSpam)}
          sub={s.overSpam.length ? `${s.overSpam.length} above ${rules.spamPausePct}%` : `Pause limit ${rules.spamPausePct}%`} />
        <StatTile label="Domains with DNS issues" value={num(s.dnsIssues.length)} sub={`of ${num(state.domains.length)} domains`} />
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="Setup checklist" note={`${done} of ${s.steps.length} done`}>
          <div className="mb-4 space-y-3">
            <Progress label="Outreach domains" value={state.domains.length} max={TARGET.domains} />
            <Progress label="Inboxes" value={state.inboxes.length} max={s.targetInboxes} />
          </div>
          <ul className="space-y-1">
            {s.steps.map((step) => (
              <li key={step.label} className="flex items-start gap-3 rounded-input px-2 py-2 hover:bg-bone">
                {step.manual ? (
                  <button type="button" onClick={() => toggleManual(step.manual)} aria-pressed={step.done}
                    title={step.done ? 'Mark as not done' : 'Mark as done'} className="mt-0.5 shrink-0">
                    {step.done ? <CircleCheck size={17} className="text-ok" aria-hidden /> : <Circle size={17} className="text-ink/30" aria-hidden />}
                  </button>
                ) : step.done ? <CircleCheck size={17} className="mt-0.5 shrink-0 text-ok" aria-hidden /> : <Circle size={17} className="mt-0.5 shrink-0 text-ink/30" aria-hidden />}
                <div className="min-w-0 flex-1">
                  <div className={`text-[13px] ${step.done ? 'text-ink/55 line-through decoration-ink/20' : 'font-medium text-ink'}`}>
                    {step.page ? <a href={`${base}/email/${step.page}`} className="hover:underline">{step.label}</a> : step.label}
                  </div>
                  <div className="text-[11px] text-muted">
                    {step.done ? 'Done' : 'Not done'}{step.progress ? ` · ${step.progress}` : ''}{step.manual ? ' · tick by hand' : ''}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </Card>

        <Card title="How it works">
          <ol className="space-y-3 text-[13px] text-body">
            <HowStep n="1" title="Warm-up only in Instantly">
              Instantly Growth (US$47/month) keeps every inbox warm through its network of real inboxes. Warm-up stays on for good:
              without it, reputation drops within one or two months.
            </HowStep>
            <HowStep n="2" title="Our own system sends">
              Sending, taking turns between inboxes, bounces and tracking all run here, so Instantly's limits of 1,000 contacts and
              5,000 emails a month do not apply.
            </HowStep>
            <HowStep n="3" title="Domains and inboxes we own">
              {TARGET.domains} separate outreach domains with {TARGET.inboxesPerDomain} Google Workspace inboxes each, never a
              Casa-Libre domain. SPF, DKIM and DMARC are set on every domain.
            </HowStep>
            <HowStep n="4" title="Slow, clean volume">
              Each inbox sends {rules.startMin}-{rules.startMax} emails a day at first, then {rules.rampMin}-{rules.rampMax} at most.
              Every list is checked with MillionVerifier, and an address is never emailed again after its first bounce.
            </HowStep>
            <HowStep n="5" title="Weekly health check">
              Google Postmaster Tools is checked every week. Any domain above {rules.spamPausePct}% spam is paused.
            </HowStep>
          </ol>
        </Card>
      </div>
    </Page>
  )
}

function HowStep({ n, title, children }) {
  return (
    <li className="flex gap-3">
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-pill bg-ink font-mono text-[11px] text-paper">{n}</span>
      <div>
        <div className="font-semibold text-ink">{title}</div>
        <p className="text-[12px] text-secondary">{children}</p>
      </div>
    </li>
  )
}
