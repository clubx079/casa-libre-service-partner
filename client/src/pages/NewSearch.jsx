import { useState } from 'react'
import { Check, History } from 'lucide-react'
import { navigate } from '../router.js'
import { Button, Card, Empty, ErrorBanner, Field, Page, inputClass } from '../ui.jsx'
import { JobStatus } from '../status.jsx'
import { dateTime, jobTitle, num } from '../format.js'

const COUNTS = [25, 50, 100, 250, 500]

const REQUIREMENTS = [
  ['requireEmail', 'Email address'],
  ['requirePhone', 'Phone number'],
  ['requireDecisionMaker', 'Named owner or founder'],
]

const SOURCES = [
  ['google_maps', 'Google Maps', 'Best coverage. Free, scraped in a hidden browser.'],
  ['osm', 'OpenStreetMap', 'Free open map data. Tops up results.'],
  ['places_api', 'Google Places API', 'Official API. Needs GOOGLE_PLACES_API_KEY.'],
]

export default function NewSearch({ api, base, info: health, jobs, refresh: onCreated }) {
  const [category, setCategory] = useState('')
  const [location, setLocation] = useState('')
  const [target, setTarget] = useState(50)
  const [opts, setOpts] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  const o = opts || health?.defaults || { sources: ['google_maps', 'osm'], requireEmail: true, verifyEmails: true, findLinkedIn: true }
  const caps = health?.capabilities || {}
  const set = (k, v) => setOpts({ ...o, [k]: v })
  const toggleSource = (s) => set('sources', o.sources.includes(s) ? o.sources.filter((x) => x !== s) : [...o.sources, s])

  const submit = async (e) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const job = await api.createJob({ category: category.trim(), location: location.trim(), target: Number(target), options: o })
      onCreated?.()
      navigate(`${base}/searches/${job.id}`)
    } catch (err) {
      setError(`Couldn't start the search: ${err.message}`)
      setBusy(false)
    }
  }

  const recent = (jobs || []).slice(0, 6)
  const remaining = health.dailyQuota ? health.dailyQuota - health.usedToday : Infinity // 0 = no limit

  return (
    <Page title="New search" subtitle="Pick a business type and a place. You get businesses with owners, emails, phones and LinkedIn profiles.">
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_360px]">
        <form onSubmit={submit} className="space-y-5">
          <Card title="What are you looking for?" note="one search = one business type in one place">
            <div className="grid gap-4 md:grid-cols-2">
              <Field label="Business type">
                <input required value={category} onChange={(e) => setCategory(e.target.value)} className={inputClass}
                  placeholder="Dentist" autoFocus />
              </Field>
              <Field label="Location">
                <input required value={location} onChange={(e) => setLocation(e.target.value)} className={inputClass}
                  placeholder="Austin, TX" />
              </Field>
            </div>

            <div className="mt-5">
              <span className="mb-1.5 block text-[12px] font-medium text-ink/70">Number of leads</span>
              <div className="flex flex-wrap items-center gap-1.5">
                {COUNTS.map((n) => (
                  <button key={n} type="button" onClick={() => setTarget(n)} aria-pressed={Number(target) === n}
                    className={`rounded-pill border px-3.5 py-1.5 text-[13px] font-semibold transition-colors ${Number(target) === n ? 'border-ink bg-ink text-white' : 'border-line bg-card text-body hover:bg-ink/5'}`}>
                    {num(n)}
                  </button>
                ))}
                <input type="number" min="1" max="10000" value={COUNTS.includes(Number(target)) ? '' : target} placeholder="Other"
                  onChange={(e) => setTarget(e.target.value || 50)} aria-label="Custom number of leads"
                  className="w-24 rounded-pill border border-line bg-card px-3 py-1.5 text-[13px] outline-none focus:border-ink/60" />
              </div>
            </div>
          </Card>

          <Card title="Only keep leads that have" note="businesses missing these are checked but not saved">
            <div className="flex flex-wrap gap-2">
              {REQUIREMENTS.map(([key, label]) => (
                <Toggle key={key} on={Boolean(o[key])} onClick={() => set(key, !o[key])}>{label}</Toggle>
              ))}
            </div>
          </Card>

          <Card title="Sources and checks" note="defaults are free and work without any keys">
            <div className="space-y-4">
              <div>
                <span className="mb-2 block text-[12px] font-medium text-ink/70">Find businesses on</span>
                <div className="grid gap-2 md:grid-cols-3">
                  {SOURCES.map(([key, label, hint]) => {
                    const disabled = key === 'places_api' && !caps.googlePlacesApi
                    const on = o.sources.includes(key) && !disabled
                    return (
                      <button key={key} type="button" disabled={disabled} onClick={() => toggleSource(key)} aria-pressed={on}
                        className={`rounded-input border p-3 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${on ? 'border-ink bg-selected' : 'border-line bg-card hover:bg-ink/5'}`}>
                        <span className="flex items-center justify-between gap-2 text-[13px] font-semibold">
                          {label}
                          <Checkbox on={on} />
                        </span>
                        <span className="mt-1 block text-[11px] text-ink/55">{hint}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Toggle on={o.verifyEmails} onClick={() => set('verifyEmails', !o.verifyEmails)}>Verify emails with the mail server</Toggle>
                <Toggle on={o.findLinkedIn && Boolean(caps.peopleSearch)} disabled={!caps.peopleSearch} onClick={() => set('findLinkedIn', !o.findLinkedIn)}>
                  Find owners on LinkedIn
                </Toggle>
              </div>
            </div>
          </Card>

          {error && <ErrorBanner>{error}</ErrorBanner>}
          {remaining <= 0 && (
            <ErrorBanner>Today's quota of {num(health.dailyQuota)} leads is used up. New searches open again at midnight, Berlin time.</ErrorBanner>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <Button variant="primary" type="submit" loading={busy} disabled={remaining <= 0 || !o.sources.length || !category.trim() || !location.trim()}>
              {busy ? 'Starting…' : `Find ${num(Number(target) || 0)} leads`}
            </Button>
            <span className="text-[12px] text-muted">
              {health.dailyQuota ? `${num(Math.max(remaining, 0))} of ${num(health.dailyQuota)} leads left today` : 'No daily lead limit'}
              {remaining > 0 && Number(target) > remaining ? ` · this search stops at ${num(remaining)}` : ''} · about 2–3 minutes per 30 leads
            </span>
          </div>
        </form>

        <Card title="Recent searches" action={jobs?.length ? <a href={`${base}/searches`} className="text-[11px] font-medium text-secondary hover:text-ink">View all →</a> : null} padded={false}>
          {jobs == null ? (
            <p className="px-5 py-4 text-[12px] text-muted">Loading…</p>
          ) : recent.length === 0 ? (
            <Empty icon={History} title="No searches yet" hint="Your searches and their leads are saved here." />
          ) : (
            <ul>
              {recent.map((j, i) => (
                <li key={j.id} className={i ? 'border-t border-line' : ''}>
                  <a href={`${base}/searches/${j.id}`} className="block px-5 py-3 transition-colors hover:bg-bone">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[13px] font-medium text-ink">{jobTitle(j)}</span>
                      <JobStatus status={j.status} />
                    </div>
                    <div className="mt-0.5 flex justify-between gap-2 text-[11px] text-muted">
                      <span>{dateTime(j.created_at)}</span>
                      <span className="font-mono">{num(j.stats.qualified)} / {num(j.target)} leads</span>
                    </div>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </Page>
  )
}

function Toggle({ on, disabled, onClick, children }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} aria-pressed={on}
      className={`inline-flex items-center gap-2 rounded-pill border px-3.5 py-2 text-[13px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${on ? 'border-ink bg-ink text-paper' : 'border-line bg-card text-body hover:bg-ink/5'}`}>
      <Checkbox on={on} inverted={on} />
      {children}
    </button>
  )
}

function Checkbox({ on, inverted }) {
  return (
    <span aria-hidden className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-pill border ${on ? (inverted ? 'border-paper bg-paper text-ink' : 'border-ink bg-ink text-paper') : 'border-ink/30'}`}>
      {on && <Check size={11} strokeWidth={3} />}
    </span>
  )
}
