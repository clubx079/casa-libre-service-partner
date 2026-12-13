import { Component, useCallback, useEffect, useMemo, useState } from 'react'
import { Contact, Download, Radar } from 'lucide-react'
import { Badge, Button, Card, Empty, ErrorBanner, inputClass, Modal, Page, StatTile, Tab } from '../ui.jsx'
import { dateTime, num } from '../format.js'
import { LIST_FILTERS, SALES_STATUSES, statusInfo, filterLeads, sortLeads, leadKpis, completeness } from '../../../server/src/lender/leadView.js'
import { explainLead, stepCounts } from '../../../server/src/lender/explain.js'
import { moneyShort } from '../../../server/src/lender/loanScale.js'
import GrokDiscovery from './GrokDiscovery.jsx'
import LeadSources, { scrub, sourceName, metaPixelOf, adLibraryUrl } from './LeadSources.jsx'

// Every lender lead of this workspace (Lead Finder DB): filters, full research per lead with its sources,
// sales status + call notes, CSV export of the filtered list (engine columns first, then the sales columns).

const TRAFFIC_TONE = { high: 'bad', medium: 'warn', low: 'ok', none: 'ok' } // low traffic = better prospect
const STATUS_TONE = { neutral: 'neutral', info: 'info', success: 'ok', warning: 'warn', danger: 'bad' }
const EMAIL_TONE = { verified: 'ok', catch_all: 'warn', risky: 'warn', guess: 'neutral', unknown: 'neutral', invalid: 'bad' }
const nice = (s) => String(s ?? '').replace(/_/g, ' ')
const EMAIL_LABEL = { verified: 'verified', catch_all: 'catch-all', unknown: 'not checked', invalid: 'invalid', risky: 'risky', seen: 'not checked' }
const emailLabel = (st) => EMAIL_LABEL[st] || nice(st || 'not checked')
// Business contacts: own columns after sql/007; before that, the summary phone/email when it is not the owner's.
const bizPhone = (l) => l.business_phone || (l.phone && l.phone !== l.owner_phone ? l.phone : null)
const bizEmail = (l) => l.business_email || (l.email && l.email !== l.owner_email ? l.email : null)

function A({ href, children }) {
  if (!href) return null
  return <a href={href} target="_blank" rel="noopener noreferrer" className="break-all text-info underline underline-offset-2">{children || href}</a>
}

function KV({ rows }) {
  const list = rows.filter(([, v]) => v !== null && v !== undefined && v !== '' && v !== false)
  if (!list.length) return <p className="text-[12px] text-muted">Nothing found.</p>
  return (
    <div className="grid gap-x-3 gap-y-1.5 text-[13px]" style={{ gridTemplateColumns: '150px 1fr' }}>
      {list.map(([k, v]) => [<div key={`${k}-k`} className="text-muted">{k}</div>, <div key={`${k}-v`} className="text-body">{v}</div>])}
    </div>
  )
}

function Section({ title, children }) {
  return (
    <div className="mt-5">
      <h3 className="mb-2 border-b border-line pb-1 text-[11px] font-bold uppercase tracking-wider text-ink">{title}</h3>
      {children}
    </div>
  )
}

function Sources({ list }) {
  if (!list?.length) return null
  return (
    <div className="space-y-0.5">
      {list.map((s, i) => <div key={i} className="text-[12px]">{sourceName(s.source)}{s.detail ? ` - ${scrub(s.detail)}` : ''} {s.url && <A href={s.url}>[link]</A>}</div>)}
    </div>
  )
}

const RESULT_TONE = { confirmed: 'ok', found: 'ok', none: 'neutral', failed: 'bad', blocked: 'bad', skipped: 'warn', rejected: 'warn' }
const RESULT_TEXT = { confirmed: 'confirmed', found: 'found', none: 'nothing', failed: 'failed', blocked: 'blocked', skipped: 'skipped', rejected: 'rejected' }
const OUTCOME_TONE = { confirmed: 'ok', found: 'info', 'not found': 'neutral' }

// Every data point: final value, then each layer tried in order (tool, what happened, source link).
function ResearchTrail({ lender }) {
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

const VERDICT_TONE = { 'not marketing': 'ok', light: 'ok', active: 'warn', heavy: 'bad' }
const yesNo = (v) => (v === true ? 'yes' : v === false ? 'no' : 'unknown')

// Free traffic + marketing data: Chrome usage bucket, estimated visits band, organic search visibility, ads, pixels,
// reviews. Every number is shown with where it came from; estimates are labelled as estimates.
function TrafficMarketing({ s, company }) {
  const t = s.traffic || {}; const o = s.organic; const m = s.marketing; const meta = s.metaAds; const aa = s.googleAds?.adActivity; const g = s.gbp; const d = s.dataforseo?.ok ? s.dataforseo : null
  const pixel = metaPixelOf(s); const lib = adLibraryUrl(company)
  if (!d && !m && !t.cruxChecked && !t.visitBand && !o && !meta && pixel == null) return null
  return (
    <Section title="Traffic and marketing">
      <KV rows={[
        ['Marketing', m?.verdict ? <span key="mv"><Badge tone={VERDICT_TONE[m.verdict] || 'neutral'}>{m.verdict}</Badge><div className="text-[12px] text-muted">{m.evidence}</div></span> : (m ? 'not enough checked to say' : null)],
        ['Google traffic (DataForSEO)', d ? <span key="dfs"><b>~{d.organicTraffic.toLocaleString('en-US')} visits/month</b> from Google, {d.organicKeywords} keywords ({d.top10Keywords} in the top 10)<div className="text-[12px] text-muted">Worth ~US${d.trafficValueUsd.toLocaleString('en-US')}/month if bought as Google Ads. {d.source}, checked {String(d.checkedAt || '').slice(0, 10)}</div></span> : null],
        ['Google Ads (DataForSEO)', d ? (d.runningGoogleAds ? <span key="dfa"><b>yes</b>, bids on {d.paidKeywords} keywords (~US${d.paidSpendUsd.toLocaleString('en-US')}/month)</span> : 'no paid keywords found') : null],
        ['Top keywords (DataForSEO)', d?.topKeywords?.length ? d.topKeywords.map((k) => `${k.keyword} (#${k.rank ?? '?'}, ${(k.volume ?? 0).toLocaleString('en-US')} searches/mo)`).join('; ') : null],
        ['Visits per month', t.visitBand ? <span key="vb"><b>{t.visitBand}</b> <span className="text-muted">(estimate, {t.visitBandConfidence} confidence)</span><div className="text-[12px] text-muted">{t.visitBandBasis}</div></span> : null],
        ['Chrome usage (CrUX)', t.cruxChecked ? <span key="cx">{t.cruxBucket ? `${t.cruxLabel} sites by real Chrome usage` : 'not in CrUX: fewer real Chrome visitors than its public minimum'}{t.cruxMonth ? ` (${t.cruxMonth})` : ''} <A href={t.cruxSourceUrl}>[source]</A></span> : (t.cruxError && t.tier ? `not checked (${t.cruxError})` : null)],
        ['Organic search', o?.checked ? (
          <div key="og">
            <div>{o.evidence}</div>
            <ul className="ml-4 list-disc text-[12px]">
              {o.queries.map((q, i) => <li key={i}>"{q.q}": {!q.checked ? 'not checked' : q.rank ? <b>#{q.rank}</b> : `not in the top ${q.results}`}{q.url ? ' ' : ''}{q.url && <A href={q.url}>[page]</A>}</li>)}
            </ul>
            <div className="text-[11px] text-muted">{o.engine}: {o.note}</div>
          </div>
        ) : (o?.skipped ? `not checked (${o.skipped})` : null)],
        ['Brand search', o?.checked && o.brandFirst != null ? (o.brandFirst ? 'own site comes first for its name' : o.brandRank ? `own site is #${o.brandRank} for its name` : 'own site not in the results for its name') : null],
        ['Google ad activity', aa ? <span key="aa">{aa.adsCount ?? 0} ad(s){aa.firstShown ? `, first shown ${aa.firstShown}` : ''}{aa.lastShown ? `, last shown ${aa.lastShown}` : ''}{aa.daysActive ? `, ${aa.daysActive} days from first to last` : ''} <A href={aa.url}>[Transparency Center]</A></span> : null],
        ['Meta Pixel (Facebook / Instagram ads)', <span key="ma">{pixel === true ? <><b>likely</b>: Meta Pixel on the website</> : pixel === false ? 'unlikely: no Meta Pixel on the website' : 'website code not checked'} {lib && <A href={lib}>[check in Meta Ad Library]</A>}</span>],
        ['Ad pixels / call tracking', m ? (m.adPixels.length ? m.adPixels.join(', ') : 'none found on the site') : null],
        ['Google reviews', m?.reviews != null ? <span key="rv">{g ? `${m.reviews} reviews` : 'no Google Business Profile found'} {g?.url && <A href={g.url}>[Maps]</A>}</span> : null],
        ['Paid search / social', m ? `search ${yesNo(m.paidSearch)}, social ${yesNo(m.paidSocial)}` : null],
      ]} />
    </Section>
  )
}

function LeadDetail({ api, id, onSaved }) {
  const [lead, setLead] = useState(null)
  const [err, setErr] = useState(null)
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [raw, setRaw] = useState(false)

  useEffect(() => {
    let off = false
    api.lenderLead(id).then((l) => { if (!off) { setLead(l); setNote(l.sales_note || '') } }).catch((e) => !off && setErr(e.message))
    return () => { off = true }
  }, [api, id])

  const save = async (patch) => {
    setSaving(true); setErr(null)
    try {
      const { saved } = await api.saveLenderLead(id, patch)
      setLead((l) => ({ ...l, ...saved }))
      onSaved(id, saved)
    } catch (e) { setErr(e.message) } finally { setSaving(false) }
  }

  if (!lead) return err ? <ErrorBanner>{err}</ErrorBanner> : <p className="text-[12px] text-muted">Loading…</p>
  return (
    <LeadErrorBoundary>
      <LeadView lead={lead} note={note} setNote={setNote} save={save} saving={saving} err={err} raw={raw} setRaw={setRaw} />
    </LeadErrorBoundary>
  )
}

export function LeadView({ lead, note, setNote, save, saving, err, raw, setRaw }) {
  const l = lead.data || {}
  const s = l.signals || {}; const c = l.contacts || {}; const o = l.decisionMaker
  const ads = s.googleAds || {}; const g = s.gbp; const t = s.traffic || {}; const site = s.site || {}; const tags = s.tags || {}
  const oe0 = c.owner?.email; const oe = oe0 && oe0.status !== 'invalid' && (oe0.status === 'verified' || (/^(published|grok_published)/.test(oe0.source || '') && oe0.url)) ? oe0 : null // never show guesses
  const op = c.owner?.phone; const act = l.activity; const rs = l.research || {}

  return (
    <div>
      <div className="flex items-start justify-between gap-3">
        <div className="text-[12px] text-muted">
          <A href={lead.website}>{lead.domain || lead.website}</A>{lead.city || lead.state ? ` - ${[lead.city, lead.state].filter(Boolean).join(', ')}` : ''}
        </div>
        <div className="text-right">
          {lead.blocked ? <Badge tone="bad">Blocked: {nice(lead.blocked)}</Badge> : null}
        </div>
      </div>

      <div className="mt-4 rounded-[14px] border border-line bg-bone p-3">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="ll-status" className="text-[12px] font-semibold text-ink">Sales status</label>
          <select id="ll-status" className="rounded-input border border-ink/20 bg-card px-2.5 py-1.5 text-[13px]" disabled={saving}
            value={lead.sales_status || 'new'} onChange={(e) => save({ status: e.target.value })}>
            {SALES_STATUSES.map((st) => <option key={st.value} value={st.value}>{st.label}</option>)}
          </select>
          {lead.sales_updated_at && <span className="text-[11px] text-muted">updated {dateTime(lead.sales_updated_at)}{lead.sales_updated_by ? ` by ${lead.sales_updated_by}` : ''}</span>}
        </div>
        <textarea className={`${inputClass} mt-2`} rows={2} placeholder="Call notes (who you spoke to, what they said, next step)" value={note} onChange={(e) => setNote(e.target.value)} />
        <div className="mt-2 flex items-center gap-2">
          <Button variant="small" loading={saving} disabled={note === (lead.sales_note || '')} onClick={() => save({ note })}>Save note</Button>
          {err && <span className="text-[12px] text-err">{err}</span>}
        </div>
      </div>

      <Section title="Data points and sources">
        <LeadSources lead={lead} />
      </Section>

      {lead.why_fit && (
        <Section title="Why they fit">
          <div className="rounded-r-[10px] border-l-[3px] border-ok bg-ok-bg px-3 py-2 text-[13px] text-body">{lead.why_fit}</div>
        </Section>
      )}

      {l.pitch?.gaps?.length > 0 && (
        <Section title="Pitch">
          {l.pitch.opener && <p className="rounded-r-[10px] border-l-[3px] border-info bg-bone px-3 py-2 text-[13px] text-body">{l.pitch.opener}</p>}
          <ol className="ml-5 mt-2 list-decimal space-y-1 text-[13px]">
            {l.pitch.gaps.map((g, i) => (typeof g === 'string' || !g?.fact ? (
              <li key={i}>{typeof g === 'string' ? g : g?.offer || ''}</li>
            ) : (
              <li key={i}><b>{g.fact[0].toUpperCase() + g.fact.slice(1)}</b>: {g.offer} <span className="text-[11px] text-muted">({g.source}{g.url ? ' ' : ''}{g.url && <A href={g.url}>[link]</A>})</span></li>
            )))}
          </ol>
          <p className="mt-1 text-[11px] text-muted">Only gaps the engine saw on this lead; anything not checked is left out.</p>
        </Section>
      )}

      <details className="mt-6 rounded-[14px] border border-line px-4 py-3">
        <summary className="cursor-pointer text-[13px] font-semibold text-ink">All research details (people, every source, step-by-step trail, raw record)</summary>
      <Section title="Owner / decision maker">
        {o ? (
          <KV rows={[
            ['Name', <span key="n"><b>{o.name}</b> <Badge tone={o.confirmed ? 'ok' : 'warn'}>{o.confirmed ? 'confirmed (2+ sources)' : 'one source'}</Badge></span>],
            ['Title', o.title],
            ['Sources', <Sources key="s" list={o.sources} />],
            ['LinkedIn', l.linkedin?.owner ? <span key="li"><A href={l.linkedin.owner.url} /> <Badge tone={l.linkedin.owner.confidence === 'confirmed' ? 'ok' : 'warn'}>{l.linkedin.owner.confidence}</Badge></span> : null],
            ['Owner socials', l.ownerSocials ? <div key="os">{['x', 'instagram', 'facebook'].filter((k) => l.ownerSocials[k]).map((k) => <div key={k}>{k}: <A href={l.ownerSocials[k]} /></div>)}</div> : null],
          ]} />
        ) : <p className="text-[12px] text-muted">Not found - left blank rather than guessed.</p>}
        {(l.people || []).length > 1 && (
          <details className="mt-2 text-[12px]">
            <summary className="cursor-pointer text-muted">All {l.people.length} people seen</summary>
            <ul className="ml-4 mt-1 list-disc space-y-1">
              {l.people.map((p, i) => <li key={i}>{p.name}{p.title ? ` - ${p.title}` : ''}<div className="text-muted"><Sources list={p.sources} /></div></li>)}
            </ul>
          </details>
        )}
      </Section>

      <Section title="Contacts">
        <KV rows={[
          ['Owner email', oe ? <span key="oe">{oe.value} <Badge tone={EMAIL_TONE[oe.status] || 'neutral'}>{nice(oe.status)}</Badge> <span className="text-muted">{oe.status === 'verified' && !oe.url ? 'mailbox confirmed' : sourceName(oe.source)}</span> {oe.url && <A href={oe.url}>[link]</A>}</span> : null],
          ['Owner phone', op ? <span key="op">{op.e164 || op.value} {op.confidence && <Badge tone={op.confidence === 'confirmed' ? 'ok' : 'warn'}>{op.confidence}</Badge>} <span className="text-muted">{sourceName(op.source)}</span> {op.url && <A href={op.url}>[link]</A>}</span> : null],
          ['Business phones', (c.business?.phones || []).length ? <div key="bp">{c.business.phones.map((p, i) => <div key={i}>{p.value}{p.type === 'mobile' ? <span className="text-muted"> (cell, labelled on the page)</span> : p.type === 'toll_free' ? <span className="text-muted"> (toll-free)</span> : null} <A href={p.url}>[link]</A></div>)}</div> : null],
          ['Business emails', (c.business?.emails || []).length ? <div key="be">{c.business.emails.map((e, i) => <div key={i}>{e.value} <Badge tone={EMAIL_TONE[e.status] || 'neutral'}>{nice(e.status || 'seen')}</Badge> <A href={e.url}>[link]</A></div>)}</div> : null],
          ['Owner WhatsApp', c.owner?.whatsapp ? <span key="ow">{c.owner.whatsapp.e164 || c.owner.whatsapp.value} <span className="text-muted">{sourceName(c.owner.whatsapp.source)}</span> {c.owner.whatsapp.url && <A href={c.owner.whatsapp.url}>[link]</A>}</span> : null],
          ['WhatsApp', (c.business?.whatsapp || []).length ? <div key="wa">{c.business.whatsapp.map((w, i) => (typeof w === 'string' ? <div key={i}>{w}</div> : <div key={i}>{w.e164 || w.value}{w.who ? <span className="text-muted"> ({w.who})</span> : null} {w.url && <A href={w.url}>[link]</A>}</div>))}</div> : null],
          ['Company LinkedIn', l.linkedin?.company ? <A key="cl" href={l.linkedin.company.url} /> : null],
          ['Socials', Object.entries(l.socials || {}).filter(([, v]) => v).length ? <div key="so">{Object.entries(l.socials).filter(([, v]) => v).map(([k, v]) => <div key={k}>{k}: <A href={v} /></div>)}</div> : null],
        ]} />
      </Section>

      <Section title="Research completeness">
        <KV rows={[
          ['Re-enriched', l.enrichment?.runs ? <div key="en"><span>{l.enrichment.runs} time{l.enrichment.runs === 1 ? '' : 's'}, last {dateTime(l.enrichment.enrichedAt)}</span>{(l.enrichment.history || []).slice(-5).reverse().map((h, i) => <div key={i} className="text-[12px] text-muted">{dateTime(h.at)}: {(h.added || []).length ? `added ${h.added.join(', ')}` : 'nothing new found'}</div>)}</div> : null],
          ['Score', rs.score != null ? <span key="rs"><b>{rs.score}%</b>{(rs.families || []).length ? <span className="text-muted"> - owner confirmed by: {[...new Set(rs.families.map(sourceName))].join(', ')}</span> : null}</span> : null],
          ['Still missing', (rs.missing || []).join('; ')],
        ]} />
      </Section>

      <TrafficMarketing s={s} company={l.company || lead.company} />

      <Section title="Marketing signals">
        <KV rows={[
          ['Google Ads', <span key="ga">{ads.running == null ? 'unknown' : ads.running ? <b>running</b> : ads.recentlyRan ? 'stopped' : 'not running'}{ads.adCount != null ? ` (${ads.adCount} ads${ads.lastShown ? `, last ${ads.lastShown}` : ''})` : ''}{ads.liveAds30d != null ? `, ${ads.liveAds30dAtLeast ? 'at least ' : ''}${ads.liveAds30d} live in the last 30 days` : ''} <A href={ads.url}>[Transparency Center]</A></span>],
          ['Google profile', g ? <span key="gp">{g.rating ?? '-'} stars, {g.reviews ?? 0} reviews {g.category ? `(${g.category})` : ''} <A href={g.url}>[Maps]</A><div className="text-muted">{g.address}</div></span> : (s.gbpChecked ? 'No matching profile found' : null)],
          ['Traffic tier', t.tier ? <span key="tt"><b>{t.tier}</b><div className="text-[12px] text-muted">{typeof t.evidence === 'string' ? t.evidence : ''}</div></span> : null],
          ['Link rank (Common Crawl)', t.ccRank ? <span key="cc">{num(t.ccRank)} of {num(t.ccDomains)} domains{t.ccPercentile != null ? ` (top ${Math.round((100 - t.ccPercentile) * 10) / 10}%)` : ''}<div className="text-[12px] text-muted">How well other sites link to it (not a visit count)</div></span> : (t.ccInGraph === false ? 'No crawled site links to it' : null)],
          ['Grok traffic estimate', t.grokEstimate ? <span key="ge">{num(t.grokEstimate.monthlyVisits3mAvg)} visits/month, 3-month average (estimate) <A href={t.grokEstimate.url}>[source]</A></span> : null],
          ['Tranco rank', t.trancoRank ? `${num(t.trancoRank)} of the top 1M sites` : (t.tier ? 'not in the top 1M sites' : null)],
          ['Archived days (12 mo)', t.waybackDays12m != null ? `${t.waybackDays12m} days${t.waybackDays3m != null ? `, ${t.waybackDays3m} in the last 3 months, active ${t.waybackMonths12m ?? 0} of 12 months` : ''}` : null],
          ['Sitemap / blog', t.sitemapUrls != null ? `${t.sitemapUrls} pages, ${t.blogPosts ?? 0} blog posts${t.latestBlogPost ? `, newest ${t.latestBlogPost}` : ''}${t.sitemapLastmod ? `, last updated ${t.sitemapLastmod}` : ''}` : null],
          ['llms.txt', site.llmsTxt == null ? null : site.llmsTxt ? <span key="lt">yes <A href={site.llmsTxtUrl}>[file]</A></span> : 'no'],
          ['Homepage load', site.loadSeconds != null ? `${site.loadSeconds}s to download${site.loadSeconds >= 3 ? ' (slow)' : ''}` : null],
          ['Website', [site.platform, site.https === true && 'HTTPS', site.https === false && 'no SSL', site.mobileViewport === false && 'not mobile-ready', site.hasForm === false && 'no form', site.hasPhone === false && 'no phone', site.copyrightYear && `copyright ${site.copyrightYear}`].filter(Boolean).join(', ')],
          ['Tags', tags.evidence],
        ]} />
      </Section>

      <Section title="Lending activity and type">
        <KV rows={[
          ['Type', l.type ? <span key="ty">{nice(l.type)} <span className="text-muted">confidence {l.typeEvidence?.confidence ?? '-'} ({l.typeEvidence?.method || 'rules'})</span> {l.typeEvidence?.url && <A href={l.typeEvidence.url}>[evidence]</A>}</span> : null],
          ['Products', (l.products || []).map(nice).join(', ')],
          ['Recorded loans', act ? <span key="rl">{act.loans} in {act.period} ({act.scope || act.source}) <A href={act.url}>[source]</A></span> : null],
          ['Recent posts (Grok)', (l.grokActivity || []).length ? <div key="ga">{l.grokActivity.slice(0, 5).map((e, i) => <div key={i}>{e.date}: "{e.text}" <A href={e.url}>[post]</A></div>)}</div> : null],
          ['Last recorded loan', act?.lastLoan ? `${act.lastLoan}${act.daysSinceLastLoan != null ? ` (${act.daysSinceLastLoan} days ago)` : ''}${act.last90 != null ? `, ${act.last90} loans in the last 90 days` : ''}` : null],
          ['Headquarters', l.hq?.address || [l.hq?.city, l.hq?.state].filter(Boolean).join(', ')],
          ['Lends in', (l.lendsIn || []).join(', ')],
        ]} />
      </Section>

      <Section title="Found in">
        <ul className="ml-4 list-disc space-y-0.5 text-[12px]">
          {(l.discoveredFrom || []).map((d, i) => <li key={i}>{sourceName(d.source)}{d.detail ? ` - ${scrub(d.detail)}` : ''} <A href={d.url}>[link]</A></li>)}
        </ul>
      </Section>

      <Section title="How we found each data point">
        <ResearchTrail lender={l} />
      </Section>

      {(l.notes || []).length > 0 && (
        <Section title="Engine notes">
          <ul className="ml-4 list-disc space-y-0.5 text-[12px] text-muted">{l.notes.map((n, i) => <li key={i}>{scrub(n)}</li>)}</ul>
        </Section>
      )}

      <Section title="Raw record">
        <Button variant="small" onClick={() => setRaw((v) => !v)}>{raw ? 'Hide' : 'Show'} all fields</Button>
        {raw && <pre className="cl-scroll mt-2 max-h-[360px] overflow-auto whitespace-pre-wrap break-all rounded-input border border-line bg-bone p-2 text-[11px]">{JSON.stringify(l, null, 2)}</pre>}
      </Section>
      </details>
      <p className="mt-4 text-[11px] text-muted">Run {scrub(lead.run_name) || '-'}{lead.rep_batch ? ` - rep batch ${lead.rep_batch}` : ''}{l.leadSource ? ` - source ${l.leadSource}` : ''} - first seen {dateTime(lead.first_seen)} - updated {dateTime(lead.updated_at)}</p>
    </div>
  )
}

// One bad record must never blank the whole page: show the error inside the lead window instead.
class LeadErrorBoundary extends Component {
  constructor(props) { super(props); this.state = { error: null } }
  static getDerivedStateFromError(error) { return { error } }
  render() {
    if (this.state.error) return <ErrorBanner>This lead could not be shown ({String(this.state.error.message || this.state.error)}). The other leads are fine.</ErrorBanner>
    return this.props.children
  }
}

const selectClass = 'rounded-input border border-ink/20 bg-card px-2.5 py-2 text-[13px]'

// Batches of 20 leads for the reps, one time zone each; a lead is never put in two batches (kept in the DB).
function RepBatches({ api, onMade }) {
  const [data, setData] = useState(null)
  const [err, setErr] = useState(null)
  const [tz, setTz] = useState('')
  const [making, setMaking] = useState(false)

  const load = useCallback(() => {
    api.lenderBatches().then((d) => { setData(d); setErr(null) }).catch((e) => setErr(e.message))
  }, [api])
  useEffect(() => { load() }, [load])

  const make = async () => {
    setMaking(true); setErr(null)
    try { await api.createLenderBatch({ timezone: tz || null, grades: 'ABC' }); load(); onMade() } catch (e) { setErr(e.message) } finally { setMaking(false) }
  }

  if (data && !data.configured) return null
  const avail = data?.available || {}
  const batches = data?.batches || []
  return (
    <Card padded>
      <div className="flex flex-wrap items-center gap-2">
        <b className="text-[13px] text-ink">Rep batches</b>
        <span className="text-[12px] text-muted">20 leads with a phone, one time zone, best first. A lead is never batched twice.</span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <select className={selectClass} value={tz} onChange={(e) => setTz(e.target.value)} aria-label="Time zone">
            <option value="">Time zone: best leads first</option>
            {Object.entries(avail).map(([k, n]) => <option key={k} value={k}>{k} ({n} left)</option>)}
          </select>
          <Button variant="primary" loading={making} disabled={!data} onClick={make}>Make batch</Button>
        </div>
      </div>
      {err && <div className="mt-2"><ErrorBanner>{err}</ErrorBanner></div>}
      {batches.length > 0 && (
        <div className="mt-3 divide-y divide-line rounded-[12px] border border-line text-[13px]">
          {batches.map((b) => (
            <div key={b.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
              <b className="font-mono text-ink">{b.id}</b>
              <Badge>{b.timezone || 'mixed'}</Badge>
              <span className="text-muted">{(b.lead_ids || []).length} leads - {dateTime(b.created_at)}{b.created_by ? ` by ${b.created_by}` : ''}</span>
              <span className="ml-auto flex gap-3">
                <a className="text-info underline underline-offset-2" href={api.lenderBatchUrl(b.id, 'call-sheet.html')} target="_blank" rel="noopener noreferrer">Call sheet</a>
                <a className="text-info underline underline-offset-2" href={api.lenderBatchUrl(b.id, 'call-sheet.html') + '&download=1'}>Download</a>
                <a className="text-info underline underline-offset-2" href={api.lenderBatchUrl(b.id, 'leads.csv')}>CSV</a>
              </span>
            </div>
          ))}
        </div>
      )}
    </Card>
  )
}

export default function LenderLeads({ api }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [f, setF] = useState({ grade: 'LIVE', q: '', ads: 'any', owner: 'any', status: 'any', state: 'any', run: 'any' })
  const [sort, setSort] = useState({ key: 'complete', dir: 1 })
  const [open, setOpen] = useState(null)
  const [exporting, setExporting] = useState(false)
  const [finding, setFinding] = useState(false)

  const load = useCallback(() => {
    api.lenderLeads().then((d) => { setData(d); setError(null) }).catch((e) => setError(e.message))
  }, [api])
  useEffect(() => { load() }, [load])

  const leads = useMemo(() => data?.leads || [], [data])
  const kpi = useMemo(() => leadKpis(leads), [leads])
  const shown = useMemo(() => sortLeads(filterLeads(leads, f), sort.key, sort.dir), [leads, f, sort])
  const states = useMemo(() => [...new Set(leads.flatMap((l) => [l.state, ...(l.lends_in || [])]).filter(Boolean))].sort(), [leads])
  const runs = useMemo(() => [...new Set(leads.map((l) => l.run_name).filter(Boolean))].sort().reverse(), [leads])
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })
  const sortBy = (key) => setSort((s) => ({ key, dir: s.key === key ? -s.dir : 1 }))
  const onSaved = (id, saved) => setData((d) => ({ ...d, leads: d.leads.map((l) => (l.id === id ? { ...l, ...saved } : l)) }))

  const exportCsv = async () => {
    setExporting(true); setError(null)
    try {
      const { blob, name } = await api.exportLenderLeads(shown.map((l) => l.id))
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (e) { setError(e.message) } finally { setExporting(false) }
  }

  const th = (key, label, right) => (
    <th className={`px-3 py-2.5 ${right ? 'text-right' : ''} ${key ? 'cursor-pointer select-none hover:text-ink' : ''}`} onClick={key ? () => sortBy(key) : undefined}>
      {label}{sort.key === key ? (sort.dir === 1 ? ' ▲' : ' ▼') : ''}
    </th>
  )
  const openLead = open && leads.find((l) => l.id === open)

  return (
    <Page title="Lender leads" subtitle="Private, hard-money and DSCR lenders found by the lender runs: owner, contacts and why they fit. Every fact links to its source."
      actions={<><Button onClick={() => setFinding(true)}><Radar size={14} aria-hidden /> Find new lenders with Grok</Button><Button variant="primary" loading={exporting} disabled={!shown.length} onClick={exportCsv}><Download size={14} aria-hidden /> Export CSV ({num(shown.length)})</Button></>}>
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {data && !data.configured && <ErrorBanner>The Lead Finder database is not configured on this server (LEADFINDER_DB_URL / LEADFINDER_DB_SECRET_KEY). Results are still in each run's CSV.</ErrorBanner>}

      {leads.length > 0 && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
          <StatTile label="Lenders" value={num(kpi.total)} sub={`${num(kpi.blocked)} blocked`} />
          <StatTile label="With owner" value={`${num(kpi.withOwner)} / ${num(kpi.total)}`} sub={`${num(kpi.ownerConfirmed)} confirmed`} />
          <StatTile label="With phone" value={`${num(kpi.withPhone)} / ${num(kpi.total)}`} />
          <StatTile label="Owner email" value={`${num(kpi.withOwnerEmail)} / ${num(kpi.total)}`} sub={`${num(kpi.ownerEmailsVerified)} verified`} />
          <StatTile label="Running Google Ads" value={num(kpi.runningAds)} />
          <StatTile label="Worked" value={num(kpi.worked)} sub="sales status set" />
        </div>
      )}

      {data?.configured && <RepBatches api={api} onMade={load} />}

      <Card padded>
        <div className="flex flex-wrap items-center gap-2">
          {LIST_FILTERS.map((g) => <Tab key={g.value} on={f.grade === g.value} onClick={() => setF({ ...f, grade: g.value })}>{g.label}</Tab>)}
        </div>
        <div className="mt-3 grid gap-2 md:grid-cols-6">
          <input className={`${inputClass} md:col-span-2`} placeholder="Search company, owner, city, phone…" value={f.q} onChange={set('q')} />
          <select className={selectClass} value={f.ads} onChange={set('ads')} aria-label="Google Ads">
            <option value="any">Google Ads: any</option><option value="no">Not running ads</option><option value="yes">Running ads</option>
          </select>
          <select className={selectClass} value={f.owner} onChange={set('owner')} aria-label="Owner">
            <option value="any">Owner: any</option><option value="found">Owner found</option><option value="confirmed">Owner confirmed</option>
          </select>
          <select className={selectClass} value={f.status} onChange={set('status')} aria-label="Sales status">
            <option value="any">Sales status: any</option>
            {SALES_STATUSES.map((st) => <option key={st.value} value={st.value}>{st.label}</option>)}
          </select>
          <div className="flex gap-2">
            <select className={`${selectClass} min-w-0 flex-1`} value={f.state} onChange={set('state')} aria-label="State">
              <option value="any">State: any</option>{states.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
            <select className={`${selectClass} min-w-0 flex-1`} value={f.run} onChange={set('run')} aria-label="Run">
              <option value="any">Run: any</option>{runs.map((r) => <option key={r} value={r}>{scrub(r)}</option>)}
            </select>
          </div>
        </div>
      </Card>

      <div className="overflow-hidden rounded-[14px] border border-line bg-card">
        {data == null ? <p className="px-5 py-4 text-[12px] text-muted">Loading…</p>
          : !leads.length ? <Empty icon={Contact} title="No lender leads yet" hint="Start a run on the Lender runs page. Its lenders appear here when it finishes." />
            : !shown.length ? <p className="px-5 py-4 text-[12px] text-muted">No lead matches these filters.</p>
              : (
                <div className="cl-scroll overflow-x-auto">
                  <table className="w-full min-w-[1100px] text-left text-[13px]">
                    <thead className="border-b border-line bg-bone">
                      <tr className="text-[10px] font-semibold uppercase tracking-wider text-muted">
                        {th('complete', 'Data', true)}{th('company', 'Company')}{th('owner', 'Owner')}{th(null, 'Owner phone')}{th(null, 'Business phone')}{th(null, 'Owner email')}{th(null, 'Business email')}
                        {th(null, 'Google Ads')}{th(null, 'Meta Pixel')}{th(null, 'Traffic')}{th('reviews', 'Reviews', true)}{th('loans', 'Loans', true)}{th('last_loan', 'Last loan')}{th('state', 'HQ')}{th('research', 'Research', true)}{th('status', 'Sales')}
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map((l) => {
                        const st = statusInfo(l.sales_status)
                        return (
                          <tr key={l.id} className="cursor-pointer border-b border-line align-top hover:bg-bone" onClick={() => setOpen(l.id)}>
                            <td className="px-3 py-2.5 text-right font-mono text-xs" title={(() => { const c = completeness(l); return c.missing.length ? 'Missing: ' + c.missing.join(', ') : 'All data points found' })()}>{(() => { const c = completeness(l); return <>{c.have}/{c.of}{c.confirmed ? <div className="text-[11px] text-ok">{c.confirmed} confirmed</div> : null}</> })()}</td>
                            <td className="px-3 py-2.5"><b className="text-ink">{l.company}</b>{l.blocked ? <> <Badge tone="bad">blocked</Badge></> : null}<div className="text-[11px] text-muted">{l.domain}</div></td>
                            <td className="px-3 py-2.5">{l.owner_name ? <>{l.owner_name} {l.owner_confirmed && <Badge tone="ok">confirmed</Badge>}<div className="text-[11px] text-muted">{l.owner_title}</div></> : <span className="text-muted">-</span>}</td>
                            <td className="whitespace-nowrap px-3 py-2.5 font-mono text-xs">{l.owner_phone || <span className="text-muted">-</span>}{l.whatsapp ? <div className="text-[11px] text-muted">WhatsApp {l.whatsapp}</div> : null}</td>
                            <td className="whitespace-nowrap px-3 py-2.5 font-mono text-xs">{bizPhone(l) || <span className="text-muted">-</span>}</td>
                            <td className="px-3 py-2.5 text-[12px]">{l.owner_email ? <>{l.owner_email}<div><Badge tone={EMAIL_TONE[l.owner_email_status] || 'neutral'}>{emailLabel(l.owner_email_status)}</Badge></div></> : <span className="text-muted">-</span>}</td>
                            <td className="px-3 py-2.5 text-[12px]">{bizEmail(l) ? <>{bizEmail(l)}{l.business_email_status ? <div><Badge tone={EMAIL_TONE[l.business_email_status] || 'neutral'}>{emailLabel(l.business_email_status)}</Badge></div> : null}</> : <span className="text-muted">-</span>}</td>
                            <td className="px-3 py-2.5">{l.google_ads || '-'}</td>
                            <td className="px-3 py-2.5 text-[12px]" title="Facebook ad tracking code on their website: a sign they run, or ran, Facebook / Instagram ads">{l.meta_pixel === 'yes' ? <Badge tone="warn">yes</Badge> : l.meta_pixel === 'no' ? 'no' : <span className="text-muted">-</span>}</td>
                            <td className="px-3 py-2.5 text-[12px]">{l.traffic_tier ? <Badge tone={TRAFFIC_TONE[l.traffic_tier] || 'neutral'}>{l.traffic_tier}</Badge> : <span className="text-muted">-</span>}{l.visit_band ? <div className="mt-1 whitespace-nowrap font-mono text-[12px] text-ink">{l.visit_band}<span className="font-sans text-[11px] text-muted"> visits/mo</span></div> : null}</td>
                            <td className="px-3 py-2.5 text-right font-mono text-xs">{l.reviews ?? '-'}{l.rating ? <span className="text-muted"> ({l.rating})</span> : null}</td>
                            <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-xs">{l.loans || ''}{l.avg_loan_usd ? <><div className="font-sans text-[11px] text-ink">avg {moneyShort(Number(l.avg_loan_usd))}</div><div className="font-sans text-[11px] text-muted">{moneyShort(Number(l.loan_volume_usd))} on {Math.round(Number(l.loan_volume_usd) / Number(l.avg_loan_usd))} loans</div></> : null}</td>
                            <td className="whitespace-nowrap px-3 py-2.5 font-mono text-xs">{l.last_loan || ''}{l.loans_90d ? <div className="text-[11px] text-muted">{l.loans_90d} in 90d</div> : null}</td>
                            <td className="px-3 py-2.5 text-[12px]">{[l.city, l.state].filter(Boolean).join(', ')}</td>
                            <td className="px-3 py-2.5 text-right font-mono text-xs">{l.research_score != null ? `${l.research_score}%` : ''}</td>
                            <td className="px-3 py-2.5"><Badge tone={STATUS_TONE[st.tone]}>{st.label}</Badge></td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
      </div>

      {finding && (
        <Modal title="Find new lenders with Grok" subtitle="X posts and web searches, by state and city" onClose={() => setFinding(false)} wide>
          <GrokDiscovery api={api} />
        </Modal>
      )}

      {openLead && (
        <Modal title={openLead.company} subtitle={openLead.owner_name ? `${openLead.owner_name}${openLead.owner_title ? `, ${openLead.owner_title}` : ''}` : 'Owner not found'} onClose={() => setOpen(null)} wide="xl">
          <LeadDetail key={openLead.id} api={api} id={openLead.id} onSaved={onSaved} />
        </Modal>
      )}
    </Page>
  )
}
