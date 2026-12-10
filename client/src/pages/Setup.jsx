import { Card, Page } from '../ui.jsx'
import { Badge } from '../ui.jsx'

export default function Setup({ health }) {
  if (!health) return <p className="text-[12px] text-muted">Loading…</p>
  const c = health.capabilities

  const rows = [
    {
      name: 'Google Maps', on: c.googleMaps, free: true,
      what: 'Finds businesses with their phone, website, address and rating.',
      how: 'Built in. Runs in a hidden browser.',
    },
    {
      name: 'OpenStreetMap', on: c.openStreetMap, free: true,
      what: 'Adds businesses from open map data when Google Maps runs short.',
      how: 'Built in.',
    },
    {
      name: 'Email verification', on: c.smtpVerify, free: true,
      what: 'Asks each mail server whether an address exists. No email is sent.',
      how: <>Needs outbound port 25. Turn off with <code className="font-mono">SMTP_VERIFY=false</code>.</>,
    },
    {
      name: 'LinkedIn search', on: Boolean(c.peopleSearch), free: !['serper', 'brave'].includes(c.peopleSearch),
      what: 'Finds owners’ LinkedIn profiles through public search results. LinkedIn itself is never opened.',
      how: c.peopleSearch
        ? <>Using <span className="font-mono">{c.peopleSearch}</span>. For higher hit rates add <code className="font-mono">SERPER_API_KEY</code>.</>
        : <>Install the free helper: <code className="font-mono">npm run setup:search</code> in <span className="font-mono">server/</span>, then restart.</>,
    },
    {
      name: 'Google Places API', on: c.googlePlacesApi, free: false,
      what: 'Official Google data as an extra business source. 1,000 free calls a month.',
      how: <>Add <code className="font-mono">GOOGLE_PLACES_API_KEY</code>.</>,
    },
    {
      name: 'AI name reading', on: c.llm, free: false,
      what: 'Reads owner names from websites when the built-in rules find nobody.',
      how: c.llmDisabledReason
        ? <>Key found but not usable: {c.llmDisabledReason}</>
        : <>Add <code className="font-mono">ANTHROPIC_API_KEY</code>.</>,
    },
  ]

  return (
    <Page title="Setup" subtitle="What the lead finder uses, and how to turn more on. Keys go in server/.env, then restart.">
      <Card padded={false} title="Data sources and checks" note="free sources work with no keys · paid ones are optional">
        <ul>
          {rows.map((r, i) => (
            <li key={r.name} className={`grid gap-2 px-5 py-4 md:grid-cols-[220px_minmax(0,1fr)_auto] md:items-center md:gap-5 ${i ? 'border-t border-line' : ''}`}>
              <div>
                <div className="text-[13px] font-semibold text-ink">{r.name}</div>
                <div className="font-mono text-[10px] uppercase tracking-label text-ink/40">{r.free ? 'Free' : 'Needs a key'}</div>
              </div>
              <div className="text-xs text-body">
                <p>{r.what}</p>
                <p className="mt-0.5 text-[11px] text-muted">{r.how}</p>
              </div>
              <div>
                {r.on ? <Badge tone="ok">On</Badge> : r.name === 'AI name reading' && c.llmDisabledReason ? <Badge tone="warn">Needs attention</Badge> : <Badge tone="neutral">Off</Badge>}
              </div>
            </li>
          ))}
        </ul>
      </Card>
    </Page>
  )
}
