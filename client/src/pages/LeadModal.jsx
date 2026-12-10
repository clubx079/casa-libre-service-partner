import { useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { Modal } from '../ui.jsx'
import { EmailStatus, MatchStatus } from '../status.jsx'
import { cleanTitle, domainOf, num } from '../format.js'

const EMAIL_TYPES = { personal: 'Personal', generic: 'Shared inbox', other: 'Other domain' }
const EMAIL_STATUS = { valid: 'verified', invalid: 'rejected', 'catch-all': 'catch-all', unknown: 'no answer', 'no-mx': 'no mail server' }
const SOURCES = { listing: 'Map listing', website: 'Website', 'tel-link': 'Website', text: 'Website' }
const PERSON_SOURCES = { 'team-card': 'team page', heading: 'website heading', text: 'website text', 'json-ld': 'website data', llm: 'AI reading', 'linkedin-search': 'LinkedIn search' }

export default function LeadModal({ lead: l, onClose }) {
  const dm = l.decisionMaker
  const others = (l.people || []).filter((p) => p.name !== dm?.name)
  const socials = Object.entries(l.socials || {}).filter(([k, v]) => k !== 'linkedinPeople' && v)

  return (
    <Modal wide title={l.business} subtitle={[l.category, l.address].filter(Boolean).join(' · ')} onClose={onClose}>
      <div className="space-y-5">
        <section className="rounded-[14px] border border-line p-4">
          <h3 className="text-xs font-bold">Owner / decision maker</h3>
          {dm ? (
            <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-start">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-pill bg-ink text-[14px] font-bold text-paper" aria-hidden>
                {dm.name.replace(/^dr\.?\s+/i, '').charAt(0)}
              </div>
              <div className="min-w-0 flex-1 space-y-2">
                <div>
                  <div className="text-[14px] font-semibold">{dm.name}</div>
                  <div className="text-[12px] text-secondary">{cleanTitle(dm.title) || dm.role}</div>
                  <div className="mt-0.5 text-[11px] text-muted">Found on {PERSON_SOURCES[dm.source] || dm.source}</div>
                </div>
                {dm.email && (
                  <Row label="Email">
                    <Copyable value={dm.email} />
                    <EmailStatus status={dm.emailStatus} />
                  </Row>
                )}
                {dm.linkedin && (
                  <Row label="LinkedIn">
                    <a href={dm.linkedin} target="_blank" rel="noreferrer" className="truncate font-mono text-xs underline underline-offset-2">{dm.linkedin.replace(/^https:\/\/(www\.)?/, '')} ↗</a>
                    <MatchStatus level={dm.linkedinConfidence} />
                  </Row>
                )}
              </div>
            </div>
          ) : (
            <p className="mt-2 text-[12px] text-muted">No owner or founder was named on the website or found on LinkedIn.</p>
          )}
        </section>

        <div className="grid gap-5 md:grid-cols-2">
          <section>
            <h3 className="mb-2 text-xs font-bold">Emails <span className="font-mono font-normal text-muted">{num(l.emails?.length || 0)}</span></h3>
            {l.emails?.length ? (
              <ul className="space-y-2">
                {l.emails.map((e) => (
                  <li key={e.email} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <Copyable value={e.email} />
                    <span className="text-[11px] text-muted">{EMAIL_TYPES[e.type] || e.type}{e.status ? ` · ${EMAIL_STATUS[e.status] || e.status}` : ''}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="text-[12px] text-muted">None found.</p>}
          </section>

          <section>
            <h3 className="mb-2 text-xs font-bold">Phones <span className="font-mono font-normal text-muted">{num((l.phones?.length || 0) + (l.whatsapp?.length || 0))}</span></h3>
            {l.phones?.length || l.whatsapp?.length ? (
              <ul className="space-y-2">
                {l.phones?.map((p) => (
                  <li key={p.e164} className="flex flex-wrap items-center gap-x-2">
                    <Copyable value={p.display} />
                    <span className="text-[11px] text-muted">{p.type === 'MOBILE' ? 'Mobile' : 'Phone'} · {SOURCES[p.source] || p.source}</span>
                  </li>
                ))}
                {l.whatsapp?.map((w) => (
                  <li key={w} className="flex flex-wrap items-center gap-x-2">
                    <Copyable value={w} />
                    <span className="text-[11px] text-muted">WhatsApp</span>
                  </li>
                ))}
              </ul>
            ) : <p className="text-[12px] text-muted">None found.</p>}
          </section>
        </div>

        {others.length > 0 && (
          <section>
            <h3 className="mb-2 text-xs font-bold">Other people <span className="font-mono font-normal text-muted">{num(others.length)}</span></h3>
            <ul className="divide-y divide-line rounded-[14px] border border-line">
              {others.map((p) => (
                <li key={p.name} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium">{p.name}</div>
                    <div className="text-[11px] text-muted">{cleanTitle(p.title)}</div>
                  </div>
                  <div className="flex items-center gap-2 text-xs">
                    {p.email && <span className="font-mono">{p.email}</span>}
                    {p.linkedin && <a href={p.linkedin} target="_blank" rel="noreferrer" className="font-medium underline underline-offset-2">LinkedIn ↗</a>}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="border-t border-line pt-4">
          <h3 className="mb-2 text-xs font-bold">Links</h3>
          <div className="flex flex-wrap gap-1.5">
            {l.website && <LinkPill href={l.website}>{domainOf(l.website)}</LinkPill>}
            {l.mapsUrl && <LinkPill href={l.mapsUrl}>Map listing</LinkPill>}
            {socials.map(([k, v]) => (
              <LinkPill key={k} href={v}>{{ linkedinCompany: 'Company LinkedIn', facebook: 'Facebook', instagram: 'Instagram', twitter: 'X / Twitter', youtube: 'YouTube', tiktok: 'TikTok' }[k] || k}</LinkPill>
            ))}
          </div>
          <p className="mt-3 text-[10px] text-muted">
            Lead score {num(l.score)} · source {l.source === 'google_maps' ? 'Google Maps' : l.source === 'openstreetmap' ? 'OpenStreetMap' : l.source}
            {l.notes?.length ? ` · ${l.notes.join(' · ')}` : ''}
          </p>
        </section>
      </div>
    </Modal>
  )
}

function Row({ label, children }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="w-16 text-[11px] text-muted">{label}</span>
      {children}
    </div>
  )
}

function Copyable({ value }) {
  const [done, setDone] = useState(false)
  const copy = async () => {
    try { await navigator.clipboard.writeText(value); setDone(true); setTimeout(() => setDone(false), 1200) } catch { /* clipboard blocked */ }
  }
  return (
    <button type="button" onClick={copy} title="Copy" aria-label={`Copy ${value}`}
      className="group inline-flex max-w-full items-center gap-1.5 font-mono text-xs text-ink hover:text-ink/70">
      <span className="truncate">{value}</span>
      {done ? <Check size={12} className="text-ok" aria-hidden /> : <Copy size={12} className="text-muted opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100" aria-hidden />}
      {done && <span className="text-[10px] text-ok">Copied</span>}
    </button>
  )
}

function LinkPill({ href, children }) {
  return (
    <a href={href} target="_blank" rel="noreferrer"
      className="rounded-pill border border-line bg-card px-2.5 py-1.5 text-xs font-medium text-body transition-colors hover:bg-ink/5">
      {children} ↗
    </a>
  )
}
