// Rep outputs: batches of leads for the sales reps (one time zone per batch, a lead is never batched twice) and a
// printable HTML call sheet per batch. Pure (no DB, no network): the server and the tests use it.
//
// Batch membership lives in the Lead Finder DB (lender_leads.rep_batch + lender_rep_batches, sql/005), never only
// in files: the app's run folders do not survive a redeploy.
import { realOwnerEmail, bestBusinessEmail } from './export.js';

// ---------- time zones ----------

// HQ state -> the time zone most of the state is in (the state's biggest cities).
const TZ_STATES = {
  Eastern: 'CT DE DC FL GA IN KY ME MD MA MI NH NJ NY NC OH PA RI SC VT VA WV',
  Central: 'AL AR IL IA KS LA MN MS MO NE ND OK SD TN TX WI',
  Mountain: 'AZ CO ID MT NM UT WY',
  Pacific: 'CA NV OR WA',
  Alaska: 'AK',
  Hawaii: 'HI',
};
export const TIMEZONE_BY_STATE = Object.fromEntries(Object.entries(TZ_STATES).flatMap(([tz, s]) => s.split(' ').map((st) => [st, tz])));
export const TIMEZONES = [...Object.keys(TZ_STATES), 'Unknown'];

// Cities on the other side of a state's time-zone line (HQ city wins over the state default).
const CITY_TZ = {
  TN: { Eastern: /^(knoxville|chattanooga|johnson city|kingsport|bristol|cleveland|maryville|morristown|oak ridge|sevierville|gatlinburg|pigeon forge|athens|greeneville|elizabethton)$/i },
  FL: { Central: /^(pensacola|panama city|panama city beach|destin|fort walton beach|navarre|crestview|niceville|milton|gulf breeze|defuniak springs|marianna)$/i },
  TX: { Mountain: /^(el paso|horizon city|socorro|canutillo|anthony)$/i },
  KY: { Central: /^(bowling green|paducah|owensboro|henderson|hopkinsville|madisonville|murray|glasgow|elizabethtown)$/i },
  IN: { Central: /^(gary|hammond|merrillville|valparaiso|crown point|evansville|schererville|munster|highland|portage|michigan city)$/i },
  ID: { Pacific: /^(coeur d'alene|lewiston|moscow|post falls|sandpoint)$/i },
  OR: { Mountain: /^(ontario)$/i },
  KS: { Mountain: /^(goodland|sharon springs|tribune|syracuse)$/i },
  MI: { Central: /^(iron mountain|menominee|ironwood)$/i },
};

/** HQ state (+ city) -> 'Eastern' | 'Central' | 'Mountain' | 'Pacific' | 'Alaska' | 'Hawaii' | 'Unknown'. */
export function timezoneFor(state, city = null) {
  const st = String(state || '').trim().toUpperCase();
  const c = String(city || '').trim();
  if (c && CITY_TZ[st]) for (const [tz, re] of Object.entries(CITY_TZ[st])) if (re.test(c)) return tz;
  return TIMEZONE_BY_STATE[st] || 'Unknown';
}

// ---------- batching ----------

export const BATCH_SIZE = 20;
export const BATCH_GRADES = { AB: ['A', 'B'], ABC: ['A', 'B', 'C'], A: ['A'] };
const GRADE_ORDER = { A: 0, B: 1, C: 2 };
const WORKABLE = new Set([null, undefined, '', 'new']);

/** A lead the reps may get in a new batch: kept, not worked yet, has a phone, not in a batch already. */
export function batchable(row, grades = BATCH_GRADES.AB) {
  return Boolean(row && !row.blocked && !row.rep_batch && WORKABLE.has(row.sales_status)
    && (row.phone || row.owner_phone) && grades.includes(row.grade));
}

// Best first: section (A good leads, then B; when known), fit grade, then a named contact, then points, then company.
const byBest = (a, b) => String(a.section || '').localeCompare(String(b.section || ''))
  || ((GRADE_ORDER[a.grade] ?? 3) - (GRADE_ORDER[b.grade] ?? 3))
  || (Number(Boolean(b.owner_name)) - Number(Boolean(a.owner_name)))
  || ((b.points ?? -1e9) - (a.points ?? -1e9))
  || String(a.company || a.id).localeCompare(String(b.company || b.id));

/** Unbatched, callable leads per time zone: { Eastern: 12, ... } (only zones with leads). */
export function availableByTimezone(rows, grades = BATCH_GRADES.AB) {
  const out = {};
  for (const r of rows || []) if (batchable(r, grades)) { const tz = timezoneFor(r.state, r.city); out[tz] = (out[tz] || 0) + 1; }
  return out;
}

/**
 * Pick the next batch. timezone omitted -> the zone of the best unbatched lead. Returns { timezone, ids } (ids best
 * first, at most `size`) or null when nothing is left.
 */
export function pickBatch(rows, { timezone = null, size = BATCH_SIZE, grades = BATCH_GRADES.AB } = {}) {
  const pool = (rows || []).filter((r) => batchable(r, grades)).map((r) => ({ ...r, tz: timezoneFor(r.state, r.city) })).sort(byBest);
  const tz = timezone || pool.find((r) => r.tz !== 'Unknown')?.tz || pool[0]?.tz;
  const pick = pool.filter((r) => r.tz === tz).slice(0, Math.max(1, Math.min(Number(size) || BATCH_SIZE, 100)));
  return pick.length ? { timezone: tz, ids: pick.map((r) => r.id) } : null;
}

/** Next batch id for a workspace: B01-2026-12-11, B02-..., numbered after the highest existing one. */
export function nextBatchId(existing = [], date = new Date()) {
  const n = Math.max(0, ...existing.map((b) => Number(String(b.id || b).match(/^B(\d+)/)?.[1] || 0)));
  return `B${String(n + 1).padStart(2, '0')}-${date.toISOString().slice(0, 10)}`;
}

// ---------- per-lead flags ----------

export const LEAD_SOURCES = ['airosofts_db', 'rep_sourced'];
const leadSourceOf = (l) => (LEAD_SOURCES.includes(l?.leadSource) ? l.leadSource : 'airosofts_db');
const phoneText = (p) => p?.value || p?.e164 || null;
const digits = (p) => String(phoneText(p) || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');

/**
 * How a rep may dial one number. Only a page label (or a line-type lookup) can rule out a mobile; US numbers
 * without one are "unknown" and get dialled by hand.
 */
export function dialRule(p) {
  const label = String(p?.label || '').toLowerCase();
  if (p?.type === 'mobile' || label === 'mobile') return { kind: 'mobile', handDial: true, note: 'Mobile: dial by hand, no autodialer or prerecorded message' };
  if (p?.type === 'toll_free') return { kind: 'toll_free', handDial: false, note: 'Toll-free business line' };
  if (p?.type === 'landline' || label === 'office') return { kind: 'business', handDial: false, note: 'Business line' };
  return { kind: 'unknown', handDial: true, note: 'Phone type unknown: treat as possibly mobile, dial by hand, no autodialer' };
}

const STRICT_STATES = { FL: 'Florida', OK: 'Oklahoma' };

/** Compliance + source flags for one lender record. */
export function leadFlags(l = {}) {
  const c = l.contacts || {};
  const phones = [];
  const seen = new Set();
  const add = (p, who) => {
    const d = digits(p);
    if (!d || seen.has(d)) return;
    seen.add(d);
    phones.push({ who, value: phoneText(p), type: p.type || null, label: p.label || null, url: p.url || null, ...dialRule(p) });
  };
  if (c.owner?.phone && c.owner.phone.confidence !== 'likely') add(c.owner.phone, 'direct');
  for (const p of c.business?.phones || []) add(p, 'office');
  if (c.owner?.phone && c.owner.phone.confidence === 'likely') add(c.owner.phone, 'direct (one source)');
  const comp = l.compliance || {};
  const notes = [];
  if (phones.some((p) => p.handDial)) notes.push('Dial by hand: no autodialer or prerecorded message on mobile or unknown numbers.');
  const dnc = comp.dncStatus || 'not_scrubbed';
  if (dnc === 'not_scrubbed') notes.push('Do Not Call: not scrubbed yet. Check the National DNC list before calling.');
  const st = String(l.hq?.state || '').toUpperCase();
  if (STRICT_STATES[st]) notes.push(`${STRICT_STATES[st]} has its own stricter telemarketing law.`);
  // The list's own calling note, unless it only repeats the per-number rule above.
  if (comp.callCompliance && !/^(business line|phone type unknown: treat as possibly mobile and dial by hand|has a mobile number: dial by hand only \(no autodialer or prerecorded message\); scrub against national dnc)\.?$/i.test(comp.callCompliance.trim())) notes.push(comp.callCompliance);
  return {
    leadSource: leadSourceOf(l),
    dncStatus: dnc,
    phones,
    handDial: phones.some((p) => p.handDial),
    emailOptOut: comp.emailOptOut || null,
    notes: [...new Set(notes)],
  };
}

// ---------- pitch ----------

const firstOf = (...v) => v.find((x) => x != null && x !== '' && !(Array.isArray(x) && !x.length));

function splitGaps(g) {
  if (!g) return [];
  const list = Array.isArray(g) ? g : String(g).split(/\s*\|\s*|\n+/);
  return list.map((x) => (typeof x === 'string' ? x : x?.text || [x?.gap, x?.fix].filter(Boolean).join(': ') || null))
    .filter(Boolean).map((x) => String(x).replace(/^\s*\d+[.)]\s*/, '').trim()).filter(Boolean);
}

// Gaps we observed ourselves -> the part of the offer that fixes it. Only facts on the record, never guesses.
function observedGaps(l) {
  const s = l.signals || {};
  const site = s.site || {};
  const out = [];
  const ads = s.googleAds || {};
  if (ads.running === false) out.push(ads.recentlyRan ? 'Ran Google Ads before, none in the last 30 days: we run DSCR and fix & flip campaigns from $50/day with weekly reports'
    : 'No Google Ads: we run DSCR and fix & flip campaigns from $50/day with weekly reports');
  if (!site.hasForm && !site.hasApply && (site.hasForm === false || site.hasApply === false)) out.push('No online loan application: our multi-step loan form captures every request, including partial ones');
  const old = site.copyrightYear && site.copyrightYear <= new Date().getFullYear() - 2;
  if (old || site.builder || site.mobileViewport === false || site.https === false) {
    const why = [old && `© ${site.copyrightYear}`, site.builder && `${site.platform} builder`, site.mobileViewport === false && 'not mobile-ready', site.https === false && 'no SSL'].filter(Boolean).join(', ');
    out.push(`Dated website (${why}): new SEO site built to turn visitors into loan requests`);
  }
  if (site.llmsTxt === false) out.push('Not set up for ChatGPT and other AI assistants (no llms.txt): AI-search pages and llms.txt');
  if (site.hasChat === false) out.push('No chat or instant reply on the site: our AI texting agent answers new leads within seconds, day or night');
  const n = s.gbp ? s.gbp.reviews : null;
  if (n != null && n < 25) out.push(`Few Google reviews (${n}): review requests after every funded loan`);
  if (['none', 'low'].includes(s.traffic?.tier)) out.push('Little website traffic: a page for every loan program, state and key city, plus guides');
  return out;
}

/** { opener, gaps[], source } from the record's pitch fields (any of the known shapes), else built from observed gaps. */
export function pitchFor(l = {}) {
  const p = l.pitch && typeof l.pitch === 'object' ? l.pitch : {};
  const manual = Object.values(l.manualResearch || {})[0] || {};
  const given = splitGaps(firstOf(p.gaps, l.pitchGaps, l.pitch_gaps, manual.pitchGaps));
  const gaps = given.length ? given : observedGaps(l);
  let opener = firstOf(p.opener, typeof l.pitch === 'string' ? l.pitch : null, l.pitchOpener, l.pitch_opener, manual.pitchOpener) || null;
  if (!opener && gaps.length) {
    const first = l.decisionMaker?.firstName || (l.decisionMaker?.name ? String(l.decisionMaker.name).split(/\s+/)[0] : null);
    const seen = gaps.slice(0, 3).map((g) => g.split(':')[0].trim().replace(/^./, (c) => c.toLowerCase())).join('; ');
    opener = `${first ? `${first}, I` : 'I'} looked at ${l.company || l.domain}'s online presence and saw: ${seen}.`;
  }
  return { opener, gaps, source: given.length ? (p.source || manual.source || 'record') : gaps.length ? 'observed signals' : null };
}

// ---------- call card ----------

const yn = (v) => (v === true ? 'yes' : v === false ? 'no' : null);

function adsLine(l) {
  const a = l.signals?.googleAds || {};
  const manual = Object.values(l.manualResearch || {})[0]?.googleAds;
  const status = a.running === true ? `Running Google Ads${a.adCount != null ? ` (${a.adCount} ads)` : ''}`
    : a.running === false ? (a.recentlyRan ? 'Ran Google Ads before, none in the last 30 days' : 'Not running Google Ads') : 'Unknown';
  return { status, detail: manual?.status && manual.status !== status ? manual.status : a.evidence || null, url: a.url || null };
}

function websiteFacts(l) {
  const s = l.signals?.site || {};
  const t = l.signals?.traffic || {};
  const m = Object.values(l.manualResearch || {})[0]?.website || {};
  const facts = [
    ['Platform', s.platform], ['Copyright', s.copyrightYear], ['HTTPS', yn(s.https)], ['Mobile-ready', yn(s.mobileViewport)],
    ['Online form / application', yn(s.hasForm ?? s.hasApply)], ['Chat on site', s.chatWidget || yn(s.hasChat)], ['llms.txt', yn(s.llmsTxt)],
    ['Load time', s.loadSeconds != null ? `${s.loadSeconds}s` : null], ['Pages', s.pages ?? t.sitemapUrls ?? null],
    ['Tracking', l.signals?.tags?.evidence || null], ['Google reviews', l.signals?.gbp ? `${l.signals.gbp.reviews ?? 0}${l.signals.gbp.rating ? ` (${l.signals.gbp.rating} stars)` : ''}` : null],
    ['Traffic', t.tier || null], ['Site quality', m.quality], ['Website score (0-10)', m.score], ['Notes', m.notes],
  ];
  return facts.filter(([, v]) => v != null && v !== '');
}

function activityLine(l) {
  const a = l.activity;
  const manual = Object.values(l.manualResearch || {})[0];
  const ours = a?.loans != null ? `${a.loans} recorded loans${a.period ? ` in ${a.period}` : ''}${a.lastLoan ? `, last ${String(a.lastLoan).slice(0, 10)}` : ''}` : null;
  return { text: [ours, manual?.activityEvidence].filter(Boolean).join(' | ') || null, url: a?.url || manual?.activityUrl || null };
}

/** Everything one call card shows, from a lender_leads row (columns + data). */
export function callCard(row = {}) {
  const l = row.data || {};
  const dm = l.decisionMaker;
  const ownerEmail = realOwnerEmail(l);
  const biz = bestBusinessEmail(l);
  const manual = Object.values(l.manualResearch || {})[0] || {};
  return {
    id: row.id || l.id,
    company: row.company || l.company || l.domain,
    website: row.website || l.website,
    domain: row.domain || l.domain,
    grade: row.grade || l.score?.grade || null,
    points: row.points ?? l.score?.points ?? null,
    city: row.city || l.hq?.city || null,
    state: row.state || l.hq?.state || null,
    timezone: timezoneFor(row.state || l.hq?.state, row.city || l.hq?.city),
    askFor: dm ? { name: dm.name, title: dm.title || null, confirmed: Boolean(dm.confirmed), url: (dm.sources || []).find((s) => s.url)?.url || null } : null,
    email: ownerEmail ? { value: ownerEmail.value, owner: true, url: ownerEmail.url || null } : biz ? { value: biz.value, owner: false, url: biz.url || null } : null,
    flags: leadFlags(l),
    pitch: pitchFor(l),
    whyFit: row.why_fit || l.score?.whyFit || manual.fitReason || null,
    activity: activityLine(l),
    ads: adsLine(l),
    website_facts: websiteFacts(l),
    nmls: manual.nmlsId || null,
    size: manual.size || null,
    salesStatus: row.sales_status || 'new',
    salesNote: row.sales_note || null,
  };
}

// ---------- HTML ----------

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = (u) => (/^https?:\/\//i.test(String(u || '')) ? String(u) : null);
const link = (u, text) => (safeUrl(u) ? `<a href="${esc(u)}">${esc(text || u)}</a>` : esc(text || ''));

function cardHtml(c, n) {
  const phones = c.flags.phones.length
    ? c.flags.phones.map((p) => `<li><b class="ph">${esc(p.value)}</b> <span class="muted">${esc(p.who)}</span> <span class="tag ${p.handDial ? 'warn' : 'ok'}">${esc(p.note)}</span>${p.url ? ` <span class="src">${link(p.url, 'source')}</span>` : ''}</li>`).join('')
    : '<li class="muted">No phone on file</li>';
  const ask = c.askFor
    ? `<b>${esc(c.askFor.name)}</b>${c.askFor.title ? `, ${esc(c.askFor.title)}` : ''} <span class="muted">(${c.askFor.confirmed ? 'confirmed by 2+ sources' : 'one source'})</span>${c.askFor.url ? ` <span class="src">${link(c.askFor.url, 'source')}</span>` : ''}`
    : '<span class="muted">Name not found: ask for the owner</span>';
  const gaps = c.pitch.gaps.length ? `<ol>${c.pitch.gaps.map((g) => `<li>${esc(g)}</li>`).join('')}</ol>` : '<p class="muted">No gaps recorded: ask what brings in their borrowers today.</p>';
  const facts = c.website_facts.length ? `<table class="facts">${c.website_facts.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')}</table>` : '<p class="muted">Website not checked.</p>';
  return `<section class="card">
  <header><div><span class="num">${n}</span> <b class="co">${esc(c.company)}</b> ${c.grade ? `<span class="tag">Grade ${esc(c.grade)}</span>` : ''} <span class="tag ${c.flags.leadSource === 'rep_sourced' ? 'info' : ''}">${esc(c.flags.leadSource)}</span></div>
  <div class="muted">${esc([c.city, c.state].filter(Boolean).join(', '))} - ${esc(c.timezone)} time${c.website ? ` - ${link(c.website, c.domain || c.website)}` : ''}${c.nmls ? ` - NMLS ${esc(c.nmls)}` : ''}${c.size ? ` - ${esc(c.size)} people` : ''}</div></header>
  <div class="grid">
    <div>
      <h4>Ask for</h4><p>${ask}</p>
      <h4>Phones</h4><ul class="plain">${phones}</ul>
      ${c.email ? `<h4>Email</h4><p>${esc(c.email.value)} <span class="muted">${c.email.owner ? 'owner, published' : 'business'}</span>${c.email.url ? ` <span class="src">${link(c.email.url, 'source')}</span>` : ''}</p>` : ''}
      <h4>Compliance</h4><ul>${c.flags.notes.map((x) => `<li>${esc(x)}</li>`).join('')}${c.flags.emailOptOut ? `<li>Email opt-out note: ${esc(c.flags.emailOptOut)}</li>` : ''}</ul>
    </div>
    <div>
      ${c.pitch.opener ? `<h4>Opener</h4><p class="opener">${esc(c.pitch.opener)}</p>` : ''}
      ${c.whyFit ? `<h4>Why they fit</h4><p>${esc(c.whyFit)}</p>` : ''}
      ${c.activity.text ? `<h4>Lending activity</h4><p>${esc(c.activity.text)}${c.activity.url ? ` <span class="src">${link(c.activity.url, 'source')}</span>` : ''}</p>` : ''}
      <h4>Google Ads</h4><p>${esc(c.ads.status)}${c.ads.detail ? ` <span class="muted">- ${esc(c.ads.detail)}</span>` : ''}${c.ads.url ? ` <span class="src">${link(c.ads.url, 'check')}</span>` : ''}</p>
    </div>
  </div>
  <h4>What to pitch</h4>${gaps}
  <details open><summary>Website facts</summary>${facts}</details>
  <div class="notes">Outcome: ____________________ Next step: ____________________</div>
</section>`;
}

/** Printable HTML call sheet: one card per lead, in batch order. batch: { id, timezone, created_at }. */
export function renderCallSheet(batch = {}, rows = []) {
  const cards = rows.map((r) => callCard(r));
  const title = `Call sheet ${batch.id || ''}`.trim();
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
body{font:13px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1b1b1b;margin:24px;max-width:960px}
h1{font-size:20px;margin:0 0 4px}h4{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#555;margin:10px 0 3px}
p{margin:0 0 4px}ul,ol{margin:0 0 4px;padding-left:18px}ul.plain{list-style:none;padding:0}
.card{border:1px solid #bbb;border-radius:10px;padding:12px 14px;margin:0 0 14px;page-break-inside:avoid;break-inside:avoid}
.card header{border-bottom:1px solid #ddd;padding-bottom:6px;margin-bottom:4px}.co{font-size:16px}.num{display:inline-block;min-width:22px;font-weight:700;color:#777}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}.muted{color:#666}.src{font-size:11px}.ph{font-family:ui-monospace,Consolas,monospace}
.tag{display:inline-block;font-size:11px;border:1px solid #999;border-radius:6px;padding:0 5px;margin-left:4px}.tag.warn{border-color:#b45309;color:#b45309}.tag.ok{border-color:#15803d;color:#15803d}.tag.info{border-color:#1d4ed8;color:#1d4ed8}
.opener{background:#f3f4f6;border-left:3px solid #15803d;padding:4px 8px}table.facts{border-collapse:collapse;font-size:12px}table.facts td{padding:1px 10px 1px 0;vertical-align:top}table.facts td:first-child{color:#666;white-space:nowrap}
summary{cursor:pointer;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#555;margin-top:8px}.notes{margin-top:10px;color:#777}
a{color:#1d4ed8}@media print{body{margin:10mm}a{color:inherit;text-decoration:none}.card{border-color:#888}}
</style></head><body>
<h1>${esc(title)}</h1>
<p class="muted">${cards.length} leads - ${esc(batch.timezone || 'mixed')} time${batch.created_at ? ` - made ${esc(String(batch.created_at).slice(0, 10))}` : ''}. Only facts we saw, each with its source; do not quote numbers we did not measure.</p>
<p class="muted">Calling rules: dial mobile and unknown numbers by hand (no autodialer or prerecorded messages); numbers are not scrubbed against Do Not Call yet. Email outreach must follow CAN-SPAM.</p>
${cards.map((c, i) => cardHtml(c, i + 1)).join('\n')}
</body></html>
`;
}
