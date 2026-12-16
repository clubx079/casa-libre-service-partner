// "How we found this": for one lead, every data point with its final value and the ordered list of layers that
// were tried (tool, result, detail, source URL). Pure (no Node APIs): used by the server and the browser.
// Leads researched after the research trail existed have real events (lender.trace). For older leads the steps
// are rebuilt from what the saved record holds (sources, notes, evidence) and are marked rebuilt: true.
import { TRACE_FIELDS, TOOLS } from './trace.js';

const PUBLISHED = /^(published|grok_published)/;

function toolFor(source = '') {
  const s = String(source).toLowerCase();
  if (/^(website|site|author|team|about|contact|nmls|aapl|vcard|pdf)/.test(s)) return TOOLS.fetch;
  if (/grok/.test(s)) return TOOLS.grok;
  if (/sec|edgar|form ?d/.test(s)) return TOOLS.sec;
  if (/llm|claude|haiku/.test(s)) return TOOLS.claude;
  if (/smtp/.test(s)) return TOOLS.smtp;
  if (/millionverifier/.test(s)) return TOOLS.millionverifier;
  if (/wayback|archive/.test(s)) return TOOLS.wayback;
  if (/search|mention|serp|web/.test(s)) return TOOLS.search;
  if (/maps|gbp|render|browser|transparency/.test(s)) return TOOLS.browser;
  if (/rule|template|computed/.test(s)) return TOOLS.rules;
  return TOOLS.fetch;
}
const label = (s) => String(s || '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();

// Notes like "contacts: owner email ..." -> the data point they are about.
const NOTE_FIELDS = [
  [/owner email|mailbox|catch-all|pattern/i, 'owner_email'],
  [/owner phone/i, 'owner_phone'],
  [/business email|info@|generic email/i, 'business_email'],
  [/phone/i, 'business_phone'],
  [/owner linkedin|linkedin\.com\/in/i, 'owner_linkedin'],
  [/company linkedin|linkedin\.com\/company/i, 'company_linkedin'],
  [/instagram|facebook|youtube|tiktok|socials?\b/i, 'socials'],
  [/decision maker|owner|founder|ceo|people|register|sunbiz|form d/i, 'owner'],
  [/ads transparency|google ads|ads tag/i, 'google_ads'],
  [/gbp|google maps|maps /i, 'google_profile'],
  [/traffic|tranco|common crawl|crux|organic/i, 'traffic'],
  [/site unreachable|site not checked|website|parked/i, 'marketing'],
  [/loans?|activity|recorded/i, 'activity'],
  [/type|broker|bank|credit union|not a lender/i, 'type'],
];
function noteField(text) {
  for (const [re, f] of NOTE_FIELDS) if (re.test(text)) return f;
  return null;
}
function noteResult(text) {
  if (/captcha|blocked|403|429|unusual traffic|challenge/i.test(text)) return 'blocked';
  if (/fail|error|timeout|timed out|unreachable|not readable|not loaded/i.test(text)) return 'failed';
  if (/skipped|not searched|not checked|no domain/i.test(text)) return 'skipped';
  if (/conflict|rejected|ignored|wrong|dropped|not used|guess/i.test(text)) return 'rejected';
  return 'none';
}

/** Steps rebuilt from the saved record for one field (older leads without a research trail). */
function rebuilt(l, field) {
  const ev = [];
  const add = (layer, tool, result, detail, url) => ev.push({ stage: null, field, layer, tool, result, detail: detail || null, url: url || null, rebuilt: true });
  const c = l.contacts || {};
  switch (field) {
    case 'website':
      for (const d of l.discoveredFrom || []) add(`Discovered on ${label(d.source)}`, toolFor(d.source), 'found', d.detail, d.url);
      if (l.website) add('Lender website', TOOLS.rules, 'found', l.website, l.website);
      break;
    case 'type':
      if (l.type) add('Lender type check', (l.typeEvidence?.reasons || []).some((r) => /^claude/i.test(r)) ? TOOLS.claude : TOOLS.rules, l.type === 'direct_lender' ? 'found' : 'rejected', `${label(l.type)}${l.typeEvidence?.confidence ? ` (confidence ${l.typeEvidence.confidence})` : ''}${l.typeEvidence?.reasons?.length ? `: ${l.typeEvidence.reasons.slice(0, 4).join('; ')}` : ''}`, l.typeEvidence?.url);
      break;
    case 'hq':
      if (l.hq?.city || l.hq?.state || l.hq?.address) add('Location', toolFor(l.hq?.source), 'found', [l.hq.address, l.hq.city, l.hq.state, l.hq.country].filter(Boolean).join(', '), l.hq?.url);
      break;
    case 'activity':
      if (l.activity) add(`Recorded loans (${label(l.activity.source || 'public records')})`, toolFor(l.activity.source), 'found', `${l.activity.loans ?? '?'} loans${l.activity.period ? ` in ${l.activity.period}` : ''}`, l.activity.url);
      break;
    case 'owner': {
      const dm = l.decisionMaker;
      for (const p of l.people || []) {
        const isDm = dm && p.name === dm.name;
        for (const s of p.sources || []) add(label(s.source) || 'Source', toolFor(s.source), isDm ? 'found' : 'none', `${p.name}${p.title ? `, ${p.title}` : ''}${s.detail ? ` (${s.detail})` : ''}${isDm ? '' : ' - not chosen as decision maker'}`, s.url);
      }
      if (dm && !(l.people || []).some((p) => p.name === dm.name)) for (const s of dm.sources || []) add(label(s.source) || 'Source', toolFor(s.source), 'found', `${dm.name}${dm.title ? `, ${dm.title}` : ''}`, s.url);
      if (dm) add('Decision', TOOLS.rules, dm.confirmed ? 'confirmed' : 'found', dm.confirmed ? `${dm.name} confirmed by 2+ independent sources` : `${dm.name} from one source only (not yet confirmed)`);
      break;
    }
    case 'owner_linkedin':
      if (l.linkedin?.owner?.url) add(`LinkedIn profile (${label(l.linkedin.owner.source || 'search result')})`, toolFor(l.linkedin.owner.source || 'search'), l.linkedin.owner.confidence === 'confirmed' ? 'confirmed' : 'found', l.linkedin.owner.confidence, l.linkedin.owner.url);
      break;
    case 'company_linkedin':
      if (l.linkedin?.company?.url) add(`Company LinkedIn (${label(l.linkedin.company.source || 'search result')})`, toolFor(l.linkedin.company.source || 'search'), l.linkedin.company.confidence === 'confirmed' ? 'confirmed' : 'found', l.linkedin.company.confidence, l.linkedin.company.url);
      break;
    case 'owner_email': {
      const e = c.owner?.email;
      if (e?.value) {
        const real = e.status !== 'invalid' && (e.status === 'verified' || (PUBLISHED.test(e.source || '') && e.url));
        if (real) add(PUBLISHED.test(e.source || '') ? `Published address (${label(e.source)})` : 'Mailbox check', toolFor(e.source), e.status === 'verified' ? 'confirmed' : 'found', `${e.value} (${label(e.status)})`, e.url);
        else add('Name-pattern address', TOOLS.rules, 'rejected', `a pattern guess (${label(e.status)}) was not used: not published anywhere and the mailbox could not be confirmed`);
      }
      break;
    }
    case 'owner_phone': {
      const p = c.owner?.phone;
      if (p) add(`Owner phone (${label(p.source)})`, toolFor(p.source), p.confidence === 'confirmed' ? 'confirmed' : 'found', `${p.e164 || p.value}${p.confidence ? ` (${p.confidence})` : ''}`, p.url);
      break;
    }
    case 'business_email':
      for (const e of c.business?.emails || []) add(`Business email (${label(e.source)})`, toolFor(e.source), e.status === 'invalid' || e.status === 'guess' ? 'rejected' : e.status === 'verified' ? 'confirmed' : 'found', `${e.value} (${label(e.status || 'unchecked')})`, e.url);
      break;
    case 'business_phone':
      for (const p of c.business?.phones || []) add(`Business phone (${label(p.source)})`, toolFor(p.source), 'found', `${p.e164 || p.value}${p.type ? ` (${label(p.type)})` : ''}`, p.url);
      break;
    case 'socials':
      for (const [k, v] of Object.entries(l.socials || {})) if (v) add(`${label(k)} profile`, TOOLS.fetch, 'found', v, v);
      break;
    case 'google_ads': {
      const g = l.signals?.googleAds;
      if (g) add('Google Ads check', TOOLS.browser, g.running == null ? 'none' : g.basis === 'transparency_center' ? 'confirmed' : 'found', g.evidence, g.url);
      // liveAds30d: ads the Transparency Center shows as last seen within 30 days (10+ = already markets heavily, grade C).
      // adActivity: ad count + first/last shown dates from the Transparency Center (daysActive = first to last, inclusive).
      const aa = g?.adActivity;
      if (aa?.adsCount > 0) add('Ad activity (Transparency Center dates)', TOOLS.rules, 'found', `${aa.adsCount} ad(s)${aa.firstShown ? `, first shown ${aa.firstShown}` : ''}${aa.lastShown ? `, last shown ${aa.lastShown}` : ''}${aa.daysActive ? `, ${aa.daysActive} days from first to last` : ''}`, aa.url);
      if (g?.liveAds30d != null) add('Live ads in the last 30 days', TOOLS.browser, g.liveAds30d > 0 ? 'found' : 'none', `${g.liveAds30dAtLeast ? 'at least ' : ''}${g.liveAds30d} ad(s) last shown within 30 days${g.liveAds30d >= 10 ? ' (10+: already markets heavily, graded C)' : g.liveAds30d > 0 ? ' (any live ads: at most grade B)' : ''}`, g.url);
      break;
    }
    case 'google_profile': {
      const g = l.signals?.gbp;
      if (g) add('Google Maps search', TOOLS.browser, 'found', `${g.rating ?? '-'} stars, ${g.reviews ?? 0} reviews${g.name ? ` (${g.name})` : ''}`, g.url);
      else if (l.signals?.gbpChecked) add('Google Maps search', TOOLS.browser, 'none', l.signals.gbpEvidence || 'no matching profile');
      break;
    }
    case 'traffic': {
      const t = l.signals?.traffic;
      // CrUX: Chrome UX Report popularity bucket (real Chrome usage) from the public CrUX lists; null = not in CrUX.
      if (t?.cruxChecked) add('Chrome UX Report popularity (public CrUX lists)', TOOLS.fetch, t.cruxBucket ? 'found' : 'none', t.cruxBucket ? `${t.cruxLabel} sites by real Chrome usage (${t.cruxMonth})` : `not in CrUX ${t.cruxMonth || ''}: fewer real Chrome visitors than its public minimum`, t.cruxSourceUrl);
      if (t) add('Traffic estimate (CrUX, Tranco, Common Crawl, Wayback, RDAP)', TOOLS.fetch, t.tier ? 'found' : 'none', t.evidence);
      // visitBand: an ESTIMATED monthly-visits range (never a point number), calibrated on our own sites' real sessions.
      if (t?.visitBand) add('Estimated monthly visits band', TOOLS.rules, 'found', `ESTIMATE ${t.visitBand} visits/month (${t.visitBandConfidence} confidence): ${t.visitBandBasis}`);
      // organic: where the site shows up for its market searches on a free search engine (not Google).
      const o = l.signals?.organic;
      if (o?.checked) add('Organic search visibility (free search engine, not Google)', TOOLS.search, o.rankingQueries > 0 ? 'found' : 'none', `${o.evidence} [${o.engine || 'free search'}]`);
      else if (o?.skipped) add('Organic search visibility (free search engine, not Google)', TOOLS.search, 'skipped', o.skipped);
      break;
    }
    case 'marketing': {
      const s = l.signals?.site;
      if (s) add('Lender website pages', TOOLS.fetch, s.reachable ? 'found' : s.reachable === false ? 'failed' : 'none', s.evidence || [s.https ? 'https' : null, s.hasForm ? 'form' : null, s.hasApply ? 'apply button' : null].filter(Boolean).join(', '), l.website);
      // llmsTxt: /llms.txt published (true/false; null = not checked). loadSeconds: time to download the homepage HTML.
      if (s?.llmsTxt != null) add('/llms.txt file (for AI assistants)', TOOLS.fetch, s.llmsTxt ? 'found' : 'none', s.llmsTxt ? 'the site publishes /llms.txt' : 'no /llms.txt on the site', s.llmsTxtUrl);
      if (s?.loadSeconds != null) add('Homepage download time', TOOLS.fetch, 'found', `${s.loadSeconds}s to download the homepage HTML`, s.url);
      // traffic.sitemapUrls / sitemapLastmod: pages listed in the sitemap and the newest <lastmod> date.
      // metaAds: the Grok bot's look at the Meta Ad Library (Facebook / Instagram ads active now), with that URL.
      const ma = l.signals?.metaAds;
      if (ma) add('Meta Ad Library (Grok bot)', TOOLS.grok, ma.running ? 'found' : 'none', `${ma.running ? 'Meta ads running' : 'no active Meta ads'}${ma.count != null ? ` (${ma.count})` : ''}: ${ma.evidence || ''}`, ma.url);
      // marketing: one verdict (not marketing / light / active / heavy) from ads, pixels, organic and reviews.
      const mk = l.signals?.marketing;
      if (mk) add('Marketing summary (ads, pixels, organic, reviews)', TOOLS.rules, mk.verdict ? 'found' : 'none', `${mk.verdict || 'unknown'}: ${mk.evidence}`);
      if (l.signals?.traffic?.sitemapUrls != null) add('Sitemap', TOOLS.fetch, l.signals.traffic.sitemapUrls ? 'found' : 'none', l.signals.traffic.sitemapUrls ? `${l.signals.traffic.sitemapUrls} pages${l.signals.traffic.sitemapLastmod ? `, newest update ${l.signals.traffic.sitemapLastmod}` : ''}` : 'no sitemap');
      break;
    }
    case 'grade':
      if (l.score?.grade) add('Scoring rules (points)', TOOLS.rules, 'found', `grade ${l.score.grade}, ${l.score.points} points: ${(l.score.reasons || []).slice(0, 6).join('; ')}`);
      if (l.score?.whyFit) add('Why-they-fit sentence', l.score.whySource === 'claude' ? TOOLS.claude : TOOLS.rules, 'found', l.score.whySource === 'claude' ? 'written by Claude' : 'template');
      // pitch: opener + numbered gaps for the rep, built only from observed facts (pitch.js).
      if (l.pitch) add('Pitch (opener + what to pitch)', TOOLS.rules, l.pitch.gaps?.length ? 'found' : 'none', l.pitch.gaps?.length ? `${l.pitch.gaps.length} observed gap(s): ${l.pitch.gaps.map((g) => `${g.fact} [${g.source}]`).join('; ')}` : 'no gap observed');
      break;
    case 'blocked':
      add('Qualify rules', TOOLS.rules, l.blocked ? 'rejected' : 'found', l.blocked ? `blocked: ${label(typeof l.blocked === 'object' ? l.blocked.reason || JSON.stringify(l.blocked) : l.blocked)}` : 'kept (small direct lender)');
      break;
    default:
  }
  // Notes the stages left (failures, skips, conflicts) for this field.
  for (const n of l.notes || []) {
    const text = String(n);
    if (noteField(text.replace(/^[a-z]+:\s*/i, '')) !== field) continue;
    const stage = (text.match(/^([a-z]+):/i) || [])[1] || null;
    ev.push({ stage, field, layer: stage ? `${label(stage)} note` : 'Note', tool: /^grok/i.test(text) ? TOOLS.grok : TOOLS.rules, result: noteResult(text), detail: text.replace(/^[a-z]+:\s*/i, '').slice(0, 300), url: (text.match(/https?:\/\/\S+/) || [null])[0], rebuilt: true });
  }
  return ev;
}

/** Final shown value of a field (or null). */
function finalValue(l, field) {
  const c = l.contacts || {};
  const e = c.owner?.email;
  switch (field) {
    case 'website': return l.website || null;
    case 'type': return l.type ? label(l.type) : null;
    case 'hq': return [l.hq?.city, l.hq?.state, l.kind === 'business' ? l.hq?.country || l.country : null].filter(Boolean).join(', ') || null;
    case 'activity': return l.activity ? `${l.activity.loans ?? '?'} loans${l.activity.period ? ` in ${l.activity.period}` : ''}` : null;
    case 'owner': return l.decisionMaker ? `${l.decisionMaker.name}${l.decisionMaker.title ? `, ${l.decisionMaker.title}` : ''}` : null;
    case 'owner_linkedin': return l.linkedin?.owner?.url || null;
    case 'company_linkedin': return l.linkedin?.company?.url || null;
    case 'owner_email': return e?.value && e.status !== 'invalid' && (e.status === 'verified' || (PUBLISHED.test(e.source || '') && e.url)) ? e.value : null;
    case 'owner_phone': return c.owner?.phone ? c.owner.phone.e164 || c.owner.phone.value : null;
    case 'business_email': return (c.business?.emails || []).filter((x) => !['guess', 'invalid'].includes(x.status)).map((x) => x.value).join(', ') || null;
    case 'business_phone': return (c.business?.phones || []).map((x) => x.e164 || x.value).join(', ') || null;
    case 'socials': return Object.entries(l.socials || {}).filter(([, v]) => v).map(([k]) => k).join(', ') || null;
    case 'google_ads': { const g = l.signals?.googleAds; return g ? (g.running === true ? 'running' : g.running === false ? 'not running' : 'unknown') : null; }
    case 'google_profile': { const g = l.signals?.gbp; return g ? `${g.rating ?? '-'} stars, ${g.reviews ?? 0} reviews` : null; }
    case 'traffic': { const t = l.signals?.traffic; return t?.tier ? `${t.tier}${t.visitBand ? ` (est. ${t.visitBand} visits/month)` : ''}` : null; }
    case 'marketing': { const s = l.signals?.site; const v = l.signals?.marketing?.verdict; return s ? `${s.reachable ? 'site read' : 'site not reachable'}${v ? `, ${v}` : ''}` : null; }
    case 'grade': return l.score?.grade ? `${{ A: 'Strong fit', B: 'Medium fit', C: 'Weak fit' }[l.score.grade] || l.score.grade} (${l.score.points} points)` : null;
    case 'blocked': return l.blocked ? `blocked: ${label(typeof l.blocked === 'object' ? l.blocked.reason || '' : l.blocked)}` : 'kept';
    default: return null;
  }
}

const PRIMARY_STAGES = {
  website: ['discover', 'qualify'], type: ['discover', 'qualify'], hq: ['discover', 'qualify'], activity: ['discover', 'qualify'], blocked: ['discover', 'qualify'],
  owner: ['people'], owner_linkedin: ['people', 'contacts'],
  owner_email: ['contacts'], owner_phone: ['contacts'], business_email: ['contacts'], business_phone: ['contacts'], company_linkedin: ['contacts'], socials: ['contacts'],
  google_ads: ['signals'], google_profile: ['signals'], traffic: ['signals'], marketing: ['signals'], grade: ['score'],
};

// Business leads (searches, src/business/engine.js): no lender type, loan activity, ads, traffic or grade.
export const BUSINESS_FIELDS = ['website', 'hq', 'owner', 'owner_linkedin', 'owner_email', 'owner_phone', 'business_email', 'business_phone', 'company_linkedin', 'socials'];
const BUSINESS_LABELS = { hq: 'Location', website: 'Website' };
// "Lender site about / team pages" -> "Business site ..." on business leads (older events, rebuilt steps).
const asBusiness = (t) => (t == null ? t : String(t).replace(/\bLenders\b/g, 'Businesses').replace(/\bLender\b/g, 'Business').replace(/\blender's\b/g, "business's").replace(/\blenders\b/g, 'businesses').replace(/\blender\b/g, 'business'));

/**
 * explainLead(lender) -> [{ field, label, value, outcome: 'confirmed'|'found'|'not found', rebuilt, steps: [event] }]
 * steps are in the order they happened; outcome comes from the final value and the strongest step.
 * Business records (kind 'business') get only BUSINESS_FIELDS, worded for a business.
 */
export function explainLead(l = {}) {
  const business = l?.kind === 'business';
  if (business) {
    return explainFields(l, BUSINESS_FIELDS.map((f) => [f, BUSINESS_LABELS[f] || TRACE_FIELDS[f]]))
      .map((r) => ({ ...r, steps: r.steps.map((st) => ({ ...st, layer: asBusiness(st.layer), detail: asBusiness(st.detail) })) }));
  }
  return explainFields(l, Object.entries(TRACE_FIELDS));
}

function explainFields(l, fields) {
  const out = [];
  for (const [field, name] of fields) {
    const recorded = Array.isArray(l.trace) ? l.trace.filter((e) => e.field === field) : [];
    // The field's own stage ran before the trail existed (e.g. only Grok is recorded): rebuild that part.
    const ownStageRecorded = recorded.some((e) => (PRIMARY_STAGES[field] || []).includes(e.stage));
    const steps = ownStageRecorded ? recorded : [...rebuilt(l, field).filter((e) => !/^grok/i.test(e.stage || '') || !recorded.length), ...recorded];
    if (!steps.length) {
      steps.push({ stage: null, field, layer: 'No record', tool: TOOLS.rules, result: 'none', rebuilt: true, url: null,
        detail: Array.isArray(l.trace) && l.trace.length ? 'no layer reported anything for this data point' : 'nothing saved for this data point (lead researched before the research trail existed)' });
    }
    const value = finalValue(l, field);
    const outcome = !value ? 'not found' : steps.some((s) => s.result === 'confirmed') ? 'confirmed' : 'found';
    out.push({ field, label: name, value, outcome, rebuilt: steps.some((x) => x.rebuilt), steps });
  }
  return out;
}

/** Counts of step results for one field (for the compact summary line). */
export function stepCounts(steps = []) {
  const n = {};
  for (const s of steps) n[s.result] = (n[s.result] || 0) + 1;
  return n;
}
