import { Badge } from '../ui.jsx'
import { explainLead } from '../../../server/src/lender/explain.js'
import { loanScale } from '../../../server/src/lender/loanScale.js'

// Lead page, top section: every data point on the left; on the right, where we found it (tool + page link)
// and what checked it (MillionVerifier, a second source, ...). Built from the saved record; nothing is guessed.

const nice = (s) => String(s ?? '').replace(/_/g, ' ')
const n = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? '-' : Number(v).toLocaleString('en-US'))
const day = (iso) => (iso ? String(iso).slice(0, 10) : null)
const list = (v) => (Array.isArray(v) ? v : [])
const digits = (v) => String(v || '').replace(/\D/g, '').slice(-10)

/** Display text without internal names (run ids, people). */
export function scrub(text) {
  if (text == null) return text
  return String(text)
    .replace(/hamza[_\s-]*manual[_\s-]*(research)?[_\s-]*(list)?/gi, 'hand research ')
    .replace(/hamza'?s?\s*/gi, '')
    .replace(/\s{2,}/g, ' ').trim()
}

// The tools the engine uses, and what each one is for (shown above the data points).
export const TOOL_GUIDE = [
  ['Company website', "the lender's own pages: team, about, contact"],
  ['Web search', 'free search results, including LinkedIn profile links (LinkedIn itself is never opened)'],
  ['Grok bot', 'searches X posts and the web for owners, contacts and recent lending posts'],
  ['Claude', "reads the website when the engine's rules are not sure"],
  ['DataForSEO', 'monthly visits from Google, keywords, and whether they pay for Google Ads'],
  ['Google Ads Transparency Center', "Google's public record of a company's ads"],
  ['Google Maps profile', 'reviews, rating and address'],
  ['Meta Pixel check', 'looks for the Facebook ad tracking code on the website (a sign of Facebook / Instagram ads)'],
  ['Meta Ad Library link', 'one click opens the live search of their Facebook / Instagram ads, to check by hand'],
  ['MillionVerifier', 'checks that an email mailbox really exists'],
  ['Lender directories', 'AAPL, PrivateLenderLink, NMLS, SEC filings'],
  ['Public property records', 'loans the lender actually made'],
]

/** Meta Pixel from the website tag scan: true / false, or null when the site code was not checked. */
export function metaPixelOf(signals) {
  const t = signals?.tags
  if (!t || typeof t !== 'object') return null
  return Boolean(t.metaPixel)
}

/** Meta Ad Library search (active US ads, all types) for a company name; opened by a person, not the engine. */
export function adLibraryUrl(company) {
  const q = String(company || '').replace(/\b(LLC|L\.L\.C\.|INC|Inc\.?|Corp\.?|Corporation|Co\.)\s*$/i, '').trim()
  if (!q) return null
  return `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&search_type=keyword_unordered&q=${encodeURIComponent(q)}`
}

/** Engine source ids -> the tool / place in plain words. */
export function sourceName(src) {
  const s = String(src || '').toLowerCase()
  if (!s) return 'Engine'
  if (s === 'gold') return 'Lead list'
  if (s === 'manual' || s.startsWith('hand') || s.includes('manual')) return 'Hand research'
  if (s.startsWith('sfr')) return 'SFR Analytics (property records)'
  if (s.includes('elementix')) return 'Public property records'
  if (s.startsWith('grok')) return 'Grok bot (X and web)'
  if (s === 'llm' || s.startsWith('claude')) return 'Claude (read the website)'
  if (s.startsWith('linkedin')) return 'Web search (LinkedIn result)'
  if (s === 'website_search' || s.startsWith('search')) return 'Web search'
  if (s.startsWith('aapl')) return 'AAPL member directory'
  if (s.startsWith('nmls')) return 'NMLS Consumer Access'
  if (s.startsWith('sec')) return 'SEC EDGAR (Form D)'
  if (s.startsWith('privatelenderlink')) return 'PrivateLenderLink directory'
  if (s.startsWith('biggerpockets')) return 'BiggerPockets'
  if (s.startsWith('google_') || s === 'gbp') return 'Google Maps profile'
  if (s.startsWith('county') || s.startsWith('recorder') || s.includes('deed') || s.includes('property')) return 'Public property records'
  if (s.startsWith('published')) return 'Published on a web page'
  if (s.startsWith('mx') || s.startsWith('dns')) return 'DNS lookup'
  if (/^(website|site|about|team|contact|author|vcard|pdf|hq)/.test(s)) {
    const page = s.replace(/^(website|site)[:_]?/, '')
    return page && page !== s ? `Company website (${nice(page)})` : 'Company website'
  }
  return nice(src)
}

const TOOL_WORDS = [
  [/fetch|chromium|browser/i, 'Company website'], [/search/i, 'Web search'], [/grok/i, 'Grok bot'], [/claude/i, 'Claude'],
  [/smtp/i, 'Mailbox check'], [/millionverifier/i, 'MillionVerifier'], [/dns/i, 'DNS lookup'], [/sec/i, 'SEC EDGAR'],
  [/wayback|archive/i, 'Internet Archive'], [/rules/i, 'Engine rules'],
]
const toolWords = (t) => String(t || '').split(/\s*\+\s*/).map((x) => (TOOL_WORDS.find(([re]) => re.test(x)) || [null, x])[1])

const VERIFY_TEXT = {
  verified: ['ok', 'valid mailbox'],
  catch_all: ['warn', 'catch-all domain (accepts every address, so it cannot be confirmed)'],
  unknown: ['neutral', 'could not be checked'],
  invalid: ['bad', 'invalid, do not use'],
  risky: ['warn', 'risky'],
}

function emailCheck(e) {
  if (!e?.status || e.status === 'seen' || e.status === 'guess') return null
  const [tone, text] = VERIFY_TEXT[e.status] || ['neutral', nice(e.status)]
  const by = e.verifiedBy || (e.status === 'verified' && !e.url ? 'Mailbox check (SMTP)' : null)
  if (!by && e.status === 'unknown') return null // never actually checked
  return { tone, tool: by || 'Email check', text, at: e.verifiedAt }
}

// One line per email: where it was found + what checked it. Verified first, invalid last.
const EMAIL_ORDER = { verified: 0, catch_all: 1, risky: 2, unknown: 3, seen: 3, invalid: 9 }
function emailLines(emails) {
  return [...emails].sort((a, b) => (EMAIL_ORDER[a.status] ?? 4) - (EMAIL_ORDER[b.status] ?? 4)).map((e) => {
    const k = emailCheck(e)
    return { tool: e.value, text: `found on ${sourceName(e.source || 'website')}${k ? ` - ${k.tool}: ${k.text}` : ' - not checked yet'}`, url: e.url, tone: k?.tone }
  })
}
const dedupe = (srcs) => { const seen = new Set(); return srcs.filter((x) => { const k = `${x.tool}|${x.url || ''}|${x.text || ''}`; if (seen.has(k)) return false; seen.add(k); return true }) }

// ---------- building the rows ----------

function rowsFor(lead) {
  const l = lead.data || {}
  const s = l.signals || {}; const c = l.contacts || {}; const o = l.decisionMaker
  const d = s.dataforseo?.ok ? s.dataforseo : null
  const t = s.traffic || {}; const ads = s.googleAds || {}; const m = s.marketing; const g = s.gbp
  const act = l.activity
  const oe0 = c.owner?.email
  const oe = oe0 && oe0.status !== 'invalid' && (oe0.status === 'verified' || (/^(published|grok_published)/.test(oe0.source || '') && oe0.url)) ? oe0 : null // never show guesses
  const op = c.owner?.phone
  const rows = []

  rows.push({
    key: 'owner', label: 'Owner', trace: 'owner',
    value: o?.name ? <>{o.name}{o.title ? <span className="font-normal text-secondary">, {o.title}</span> : null}</> : null,
    badge: o?.name ? (o.confirmed ? ['ok', 'confirmed by 2+ sources'] : ['warn', 'one source']) : null,
    sources: dedupe(list(o?.sources).map((x) => ({ tool: sourceName(x.source), url: x.url }))),
  })
  rows.push({
    key: 'owner_email', label: 'Owner email', trace: 'owner_email',
    value: oe?.value,
    badge: oe ? [VERIFY_TEXT[oe.status]?.[0] || 'neutral', oe.status === 'verified' ? 'verified' : nice(oe.status)] : null,
    sources: oe ? [{ tool: oe.url ? sourceName(oe.source) : 'Mailbox check', text: oe.url ? 'the owner\'s address is shown on this page' : 'found by checking the mailbox, not on a page', url: oe.url }] : [],
    checks: [emailCheck(oe)].filter(Boolean),
  })
  rows.push({
    key: 'owner_phone', label: 'Owner phone', trace: 'owner_phone',
    value: op ? op.e164 || op.value : null,
    badge: op?.confidence ? [op.confidence === 'confirmed' ? 'ok' : 'warn', op.confidence] : null,
    sources: op ? [{ tool: sourceName(op.source), text: op.detail, url: op.url }] : [],
  })
  const li = l.linkedin?.owner
  rows.push({
    key: 'owner_linkedin', label: 'Owner LinkedIn', trace: 'owner_linkedin',
    value: li?.url ? <a href={li.url} target="_blank" rel="noopener noreferrer" className="break-all text-info underline underline-offset-2">{li.url.replace(/^https?:\/\/(www\.)?/, '')}</a> : null,
    badge: li?.confidence ? [li.confidence === 'confirmed' ? 'ok' : 'warn', li.confidence] : null,
    sources: li ? [{ tool: sourceName(li.source || 'linkedin_search'), text: li.evidence || 'profile link from search results (LinkedIn itself is never opened)' }] : [],
  })
  const wa = [c.owner?.whatsapp && { ...c.owner.whatsapp, who: 'owner' }, ...list(c.business?.whatsapp)].filter(Boolean)
  rows.push({
    key: 'whatsapp', label: 'WhatsApp', trace: null,
    value: wa.length ? wa.map((w) => (typeof w === 'string' ? w : `${w.e164 || w.value}${w.who ? ` (${w.who})` : ''}`)).join(', ') : null,
    sources: wa.map((w) => (typeof w === 'string' ? { tool: 'Company website', text: 'WhatsApp link on the site' } : { tool: sourceName(w.source || 'website'), text: 'WhatsApp link', url: w.url })),
    empty: 'No WhatsApp link on the website.',
  })
  const phones = list(c.business?.phones)
  rows.push({
    key: 'business_phone', label: 'Business phone', trace: 'business_phone',
    value: phones.length ? phones.slice(0, 3).map((p) => `${p.value}${p.type === 'mobile' ? ' (cell)' : p.type === 'toll_free' ? ' (toll-free)' : ''}`).join(', ') + (phones.length > 3 ? ` +${phones.length - 3} more` : '') : null,
    sources: phones.map((p) => ({ tool: p.value, text: `found on ${sourceName(p.source || 'website')}${op && digits(p.value) === digits(op.e164 || op.value) ? ' (same number as the owner)' : ''}`, url: p.url })),
  })
  const emails = list(c.business?.emails).filter((e) => e?.value)
  const lines = emailLines(emails)
  const usable = lines.filter((x) => x.tone !== 'bad')
  rows.push({
    key: 'business_email', label: 'Business email', trace: 'business_email',
    value: usable.length ? usable.slice(0, 2).map((x) => x.tool).join(', ') + (usable.length > 2 ? ` +${usable.length - 2} more` : '') : null,
    sources: lines.slice(0, 6),
    more: lines.length > 6 ? `${lines.length - 6} more addresses in "All research details" below` : null,
  })

  // Google Ads: DataForSEO's ad database + Google's own Ads Transparency Center.
  const adsYes = d?.runningGoogleAds || ads.running === true
  const adsKnown = d || ads.running != null
  rows.push({
    key: 'google_ads', label: 'Google Ads', trace: 'google_ads',
    value: adsKnown ? (adsYes ? 'Running' : ads.recentlyRan ? 'Stopped (ran before)' : 'Not running') : null,
    badge: adsKnown ? (adsYes ? ['bad', 'spends on ads'] : ['ok', 'no ads seen']) : null,
    sources: [
      d && { tool: 'DataForSEO', text: d.runningGoogleAds ? `bids on ${n(d.paidKeywords)} keywords, about US$${n(d.paidSpendUsd)}/month` : 'no paid keywords in its ad database', at: d.checkedAt },
      ads.running != null && { tool: 'Google Ads Transparency Center', text: `${ads.adCount != null ? `${n(ads.adCount)} ads on record` : 'checked'}${ads.lastShown ? `, last shown ${ads.lastShown}` : ''}`, url: ads.url },
    ].filter(Boolean),
  })
  // Meta: Meta's API has no US business ads and its Ad Library blocks automated reads, so the signal is the
  // Meta Pixel in the website code, plus a one-click Ad Library search a person opens before calling.
  const pixel = metaPixelOf(s)
  const libUrl = adLibraryUrl(l.company || lead.company)
  rows.push({
    key: 'meta_ads', label: 'Meta Pixel (Facebook / Instagram ads)', trace: null,
    value: pixel === true ? 'Yes: Meta Pixel on the website' : pixel === false ? 'No Meta Pixel on the website' : null,
    badge: pixel === true ? ['warn', 'likely runs Meta ads'] : pixel === false ? ['ok', 'Meta ads unlikely'] : null,
    sources: [
      pixel != null && { tool: 'Company website', text: pixel ? 'Meta Pixel (Facebook ad tracking code) found in the website code: they run, or have run, Facebook / Instagram ads' : 'no Meta Pixel in the website code, so Facebook / Instagram ads are unlikely', url: l.website || null },
      libUrl && { tool: 'Meta Ad Library (open to check now)', text: 'opens the live search of active US ads for this company name', url: libUrl },
    ].filter(Boolean),
    empty: 'Website code not checked yet. Use the Meta Ad Library link to check by hand.',
  })

  // Traffic: DataForSEO's Google estimate first, then the free signals.
  const visits = d ? (Number(d.organicTraffic) || 0) + (Number(d.paidTraffic) || 0) : null
  rows.push({
    key: 'traffic', label: 'Website traffic', trace: 'traffic',
    value: d ? `${n(visits)} visits/month` : t.visitBand ? `${t.visitBand} visits/month (estimate)` : t.tier ? `${t.tier} traffic` : null,
    badge: lead.traffic_tier ? [{ high: 'bad', medium: 'warn' }[lead.traffic_tier] || 'ok', lead.traffic_tier] : null,
    sources: [
      d && { tool: 'DataForSEO', text: `${n(d.organicTraffic)} visits/month from Google search, ${n(d.organicKeywords)} keywords (${n(d.top10Keywords)} in the top 10)${d.topKeywords?.length ? `. Top: ${d.topKeywords.slice(0, 3).map((k) => k.keyword).join(', ')}` : ''}`, at: d.checkedAt },
      t.visitBand && { tool: 'Free estimate (Chrome usage data)', text: `${t.visitBand} visits/month, ${t.visitBandConfidence || 'low'} confidence`, url: t.cruxSourceUrl },
      t.grokEstimate && { tool: 'Grok bot', text: `${n(t.grokEstimate.monthlyVisits3mAvg)} visits/month (3-month average)`, url: t.grokEstimate.url },
      t.trancoRank && { tool: 'Tranco top-sites list', text: `rank ${n(t.trancoRank)} of 1M` },
    ].filter(Boolean),
  })
  rows.push({
    key: 'reviews', label: 'Google reviews', trace: 'google_profile',
    value: g ? `${n(g.reviews ?? 0)} reviews${g.rating != null ? `, ${g.rating} stars` : ''}` : s.gbpChecked ? 'No Google profile' : null,
    sources: g ? [{ tool: 'Google Maps profile', text: g.category || g.address, url: g.url }] : [],
  })
  rows.push({
    key: 'loans', label: 'Recorded loans', trace: 'activity',
    value: act ? `${n(act.loans)} in ${act.period}${act.lastLoan ? `, last ${act.lastLoan}` : ''}` : null,
    sources: act ? [{ tool: sourceName(act.source || 'county'), text: act.scope, url: act.url }] : [],
  })
  const ls = loanScale(l)
  rows.push({
    key: 'loan_scale', label: 'Loan amounts (12 months)', trace: null,
    value: ls ? <>{ls.total} total<span className="font-normal text-secondary">, average {ls.avg} per loan</span></> : null,
    sources: ls ? [{ tool: sourceName(ls.source), text: `${n(ls.loans)} loans totalling ${ls.total}${ls.scope ? ` (${ls.scope})` : ''}; average = total / number of loans`, url: ls.url }] : [],
    empty: 'No dollar amounts in the loan records we found for this lender.',
  })
  rows.push({
    key: 'type', label: 'Lender type', trace: 'type',
    value: l.type ? nice(l.type) : null,
    sources: l.type ? [{ tool: l.typeEvidence?.method === 'llm' ? 'Claude (read the website)' : 'Engine rules (website text)', text: l.typeEvidence?.confidence != null ? `confidence ${l.typeEvidence.confidence}` : null, url: l.typeEvidence?.url }] : [],
  })
  const hq = l.hq?.address || [l.hq?.city, l.hq?.state].filter(Boolean).join(', ')
  rows.push({
    key: 'hq', label: 'Headquarters', trace: 'hq',
    value: hq || null,
    sources: hq ? [{ tool: sourceName(l.hq?.source || 'website'), url: l.hq?.url }] : [],
  })
  return rows
}

// What the engine tried for a data point it did not find (from the research trail).
function triedTools(trail, field) {
  const r = trail.find((x) => x.field === field)
  if (!r) return []
  return [...new Set(r.steps.flatMap((st) => toolWords(st.tool)).filter(Boolean))]
}

// ---------- view ----------

const TONE_DOT = { ok: 'bg-ok', warn: 'bg-warn', bad: 'bg-bad' }
function Source({ s }) {
  return (
    <li className="leading-snug">
      {s.tone ? <span className={`mr-1.5 inline-block h-2 w-2 rounded-full ${TONE_DOT[s.tone] || 'bg-ink/30'}`} aria-hidden /> : null}
      <span className="font-semibold text-ink">{s.tool}</span>
      {s.text ? <span className="text-body"> - {scrub(s.text)}</span> : null}
      {s.at ? <span className="text-muted"> ({day(s.at)})</span> : null}
      {s.url ? <div><a href={s.url} target="_blank" rel="noopener noreferrer" className="break-all text-[12px] text-info underline underline-offset-2">{s.url}</a></div> : null}
    </li>
  )
}

export default function LeadSources({ lead }) {
  let rows; let trail
  try { rows = rowsFor(lead) } catch (e) { return <p className="text-[12px] text-err">Could not read this lead's data points ({e.message}).</p> }
  try { trail = explainLead(lead.data || {}) } catch { trail = [] }
  return (
    <div>
    <details className="mb-3 rounded-[12px] border border-line bg-bone px-4 py-2.5 text-[12px]">
      <summary className="cursor-pointer font-semibold text-ink">Tools used and what each one is for</summary>
      <ul className="mt-2 grid gap-x-6 gap-y-1 md:grid-cols-2">
        {TOOL_GUIDE.map(([tool, what]) => <li key={tool}><span className="font-semibold text-ink">{tool}</span> <span className="text-secondary">- {what}</span></li>)}
      </ul>
    </details>
    <div className="overflow-hidden rounded-[14px] border border-line">
      <div className="grid grid-cols-[minmax(0,5fr)_minmax(0,7fr)] border-b border-line bg-bone px-4 py-2 text-[10px] font-semibold uppercase tracking-wider text-muted">
        <div>Data point</div><div>Where we found it, and how it was checked</div>
      </div>
      {rows.map((r) => {
        const found = r.value != null && r.value !== ''
        const tried = !found && r.trace ? triedTools(trail, r.trace) : []
        return (
          <div key={r.key} className="grid grid-cols-[minmax(0,5fr)_minmax(0,7fr)] gap-4 border-b border-line px-4 py-3 last:border-0">
            <div className="min-w-0">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-muted">{r.label}</div>
              <div className={`mt-0.5 break-words text-[14px] ${found ? 'font-semibold text-ink' : 'text-muted'}`}>{found ? r.value : 'Not found'}</div>
              {found && r.badge ? <div className="mt-1"><Badge tone={r.badge[0]}>{r.badge[1]}</Badge></div> : null}
            </div>
            <div className="min-w-0 text-[13px]">
              {found && r.sources?.length ? (
                <>
                  <ul className="space-y-1">{r.sources.map((s, i) => <Source key={i} s={s} />)}</ul>
                  {r.more ? <div className="mt-1 text-[12px] text-muted">{r.more}</div> : null}
                </>
              ) : found ? <span className="text-muted">Saved by an earlier run; no source page recorded.</span> : (
                <span className="text-muted">{r.empty || (tried.length ? `Tried: ${tried.join(', ')}. Left blank rather than guessed.` : 'Not researched yet.')}</span>
              )}
              {r.checks?.length ? (
                <ul className="mt-1.5 space-y-1">
                  {r.checks.map((k, i) => (
                    <li key={i} className="flex flex-wrap items-center gap-1.5">
                      <Badge tone={k.tone}>checked</Badge>
                      <span className="font-semibold text-ink">{k.tool}</span>
                      <span className="text-body">- {k.text}</span>
                      {k.at ? <span className="text-muted">({day(k.at)})</span> : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          </div>
        )
      })}
    </div>
    </div>
  )
}
