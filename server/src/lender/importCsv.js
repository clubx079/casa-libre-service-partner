// Import a hand-built lender list (CSV, e.g. Hamza's 2026-12-10 master file) into lender records, de-duplicate it
// against the leads already in a workspace (website domain, any 10-digit phone) and merge only MISSING fields into
// our records. Pure (no DB, no network): scripts/lender/import-csv-leads.js does the reading and writing.
//
// Rules: every fact keeps its source URL; a guessed (unverified) email is never imported; our values are never
// overwritten (only empty fields are filled, lists are unioned, both sources are kept); each imported fact gets a
// research-trail event (stage 'import').
import { newLender, rootDomainOf, normName, sameName, splitFullName, prov, unionSources, isEmpty } from './schema.js';
import { realOwnerEmail } from './export.js';
import { computeScore } from './score.js';
import { trace } from './trace.js';
import { toPhone } from './contacts/phones.js';
import { emailBelongsTo } from './contacts/emails.js';
import { ATC_URL } from './signals/googleAds.js';
import { BUILDER_PLATFORMS } from './signals/site.js';
import { productsFromText } from './sources/products.js';
import { isGenericEmail } from '../extract.js';
import { LEAD_SOURCES } from './reps.js';

export const DEFAULT_SOURCE = 'hamza_manual_2026_12_10';
export const DEFAULT_LAYER = 'Hamza manual research list';
export const IMPORT_TOOL = 'import';
export const FIT_GRADE = { 5: 'A', 4: 'B', 3: 'C' };

// ---------- CSV ----------

/** RFC 4180 CSV text -> array of objects keyed by the header row (BOM, quotes, CRLF handled). */
export function parseCsv(text) {
  const s = String(text || '').replace(/^﻿/, '');
  const rows = []; let row = []; let f = ''; let q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(f); rows.push(row); row = []; f = '';
    } else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  const [head, ...body] = rows;
  if (!head) return [];
  const keys = head.map((h) => h.trim());
  return body.filter((r) => r.some((v) => v.trim())).map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? '').trim()])));
}

// ---------- helpers ----------

/** Phone -> 10 US digits ('' when not a 10-digit number). */
export const phone10 = (p) => { const d = String(p || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, ''); return d.length === 10 ? d : ''; };
const list = (v) => String(v || '').split(/\s*[;|]\s*/).map((x) => x.trim()).filter(Boolean);
const yesNo = (v) => (/^yes$/i.test(v) ? true : /^no$/i.test(v) ? false : null);
const numOrNull = (v) => (v !== '' && v != null && Number.isFinite(Number(v)) ? Number(v) : null);
const cleanName = (n) => String(n || '').replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
const httpUrl = (u) => (/^https?:\/\//i.test(String(u || '').trim()) ? String(u).trim() : null);

const PRODUCT_MAP = { hard_money: 'hard_money', fix_flip: 'fix_flip', bridge: 'bridge', ground_up: 'construction', construction: 'construction', dscr: 'dscr', rental: 'rental', multifamily_commercial: 'commercial', commercial: 'commercial' };
function products(v) {
  const out = [];
  for (const t of list(v)) {
    const p = PRODUCT_MAP[t.toLowerCase()] || productsFromText(t.replace(/_/g, ' '))[0];
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

const PERSON_PAGE = /\/(team|about|leadership|staff|our-?team|people|founders?|management|principals?|who-we-are|meet|bio)/i;
const ACTIVITY_PAGE = /privatelenderlink\.com\/transaction|funded|closed|deals?|transactions?|portfolio|news|blog|\.pdf$|\/\d{4}\/\d{2}\//i;

// Hamza's Google Ads status sentence -> our signals.googleAds shape.
function adsFrom(row, domain) {
  const s = row.google_ads_status || '';
  const live = numOrNull(row.google_ads_live_30d);
  const tag = yesNo(row.google_ads_tag_on_site);
  const base = { url: domain ? ATC_URL(domain) : null, adCount: null, adsTag: tag ? 'tag' : tag === false ? false : null, advertisers: row.google_ads_advertiser ? [row.google_ads_advertiser] : [], recentlyRan: null, basis: null, source: null };
  const ev = `${s}${row.google_ads_advertiser ? ` (advertiser ${row.google_ads_advertiser})` : ''} - manual Google Ads Transparency Center check`;
  if (/^Running Google Ads/i.test(s)) return { ...base, running: true, adCount: live ?? numOrNull(s.match(/\((\d+) ads?/)?.[1]), basis: 'transparency_center', evidence: ev };
  if (/^Ran Google Ads before/i.test(s)) return { ...base, running: false, recentlyRan: true, adCount: 0, basis: 'transparency_center', evidence: ev };
  if (/^No Google Ads in the last 30 days/i.test(s)) return { ...base, running: false, recentlyRan: false, adCount: 0, basis: 'transparency_center', evidence: ev };
  // Same rule as the engine (signals/googleAds.js combineAds): a Google Ads tag on the site means it runs or recently ran ads.
  if (/^Google Ads tag on site/i.test(s)) return { ...base, running: true, basis: 'site_tag', evidence: `${s} - Google Ads tag seen on the site` };
  return null;
}

const PLATFORM_KEYS = { 'godaddy builder': 'godaddy', godaddy: 'godaddy', wix: 'wix', squarespace: 'squarespace', weebly: 'weebly', duda: 'duda', wordpress: 'wordpress', webflow: 'webflow', 'google sites': 'google_sites', gohighlevel: 'gohighlevel', hubspot: 'hubspot_cms', shopify: 'shopify', framer: 'framer', jimdo: 'jimdo', site123: 'site123', drupal: 'drupal', joomla: 'joomla' };
function siteFrom(row) {
  if (!row.website_score && !row.website_platform && !row.website_https) return null;
  const pk = PLATFORM_KEYS[String(row.website_platform || '').toLowerCase()] || (row.website_platform ? String(row.website_platform).toLowerCase() : null);
  const chat = row.chat_widget && !/^none$/i.test(row.chat_widget) ? row.chat_widget : null;
  return {
    reachable: true,
    https: yesNo(row.website_https),
    mobileViewport: yesNo(row.website_mobile_ready),
    hasForm: yesNo(row.has_online_form),
    copyrightYear: numOrNull(row.website_copyright),
    platform: pk,
    builder: pk ? BUILDER_PLATFORMS.has(pk) : null,
    loadSeconds: numOrNull(row.website_load_seconds),
    pages: numOrNull(row.website_pages),
    llmsTxt: yesNo(row.llms_txt),
    hasChat: row.chat_widget ? Boolean(chat) : null,
    chatWidget: chat,
    issues: [],
  };
}

function tagsFrom(row) {
  const t = row.tracking_tools;
  if (!t) return null;
  const none = /^none/i.test(t);
  return {
    googleAds: yesNo(row.google_ads_tag_on_site) ? 'tag' : yesNo(row.google_ads_tag_on_site) === false ? false : null,
    ga4: none ? false : /google analytics/i.test(t) || null,
    gtm: none ? false : /tag manager/i.test(t) || null,
    metaPixel: none ? false : /meta pixel|facebook pixel/i.test(t),
    linkedinInsight: /linkedin/i.test(t) || null,
    other: /callrail/i.test(t) ? ['callrail'] : [],
    evidence: `${t} (manual check)`,
  };
}

// "17 Google reviews" is a real Google count; "site mentions 24 reviews" is not (kept as a note only).
function gbpFrom(row) {
  const m = String(row.google_reviews || '').match(/^(\d+) Google reviews?$/i);
  return m ? { reviews: Number(m[1]), rating: null, url: null, source: 'manual' } : null;
}

// ---------- one CSV row -> lender record ----------

/**
 * Map one CSV row to a lender record. Returns { lender, skipped: null } or { lender: null, skipped: reason }.
 * opts: { source, layer, leadSource, gradeMode: 'fit' | 'engine', now }
 */
export function rowToLender(row, opts = {}) {
  const source = opts.source || DEFAULT_SOURCE;
  const layer = opts.layer || DEFAULT_LAYER;
  const now = opts.now || new Date().toISOString();
  const company = String(row.company || '').trim();
  if (!company) return { lender: null, skipped: 'no company name' };
  const website = httpUrl(row.website);
  const domain = rootDomainOf(website);
  const urls = list(row.source_urls).map(httpUrl).filter(Boolean);
  const first = urls[0] || website || null;
  const ev = (field, result, detail, url) => ({ stage: 'import', field, layer, tool: IMPORT_TOOL, result, detail, url: url || null });
  const events = [];
  const tagged = (url, detail) => prov(source, url, detail);

  const l = newLender({
    company, website, domain,
    hq: { city: row.hq_city || null, state: (row.hq_state || '').toUpperCase() || null, address: null, ...(row.hq_state ? { source, url: first } : {}) },
    discoveredFrom: [tagged(first, `${layer}${row.lead_id ? `, lead ${row.lead_id}` : ''}`)],
  });
  if (!l.id) return { lender: null, skipped: 'no website, phone or name to identify the lender' };
  if (website) events.push(ev('website', 'found', website, website));
  if (l.hq.state) events.push(ev('hq', 'found', [l.hq.city, l.hq.state].filter(Boolean).join(', '), first));

  // Type, products, states lent in
  const type = row.company_type === 'direct_lender' ? 'direct_lender' : row.company_type === 'broker' ? 'broker' : 'unknown';
  if (type !== 'unknown') {
    l.type = type;
    l.typeEvidence = { confidence: 0.8, method: 'manual', reasons: [row.fit_reason].filter(Boolean), url: first };
    events.push(ev('type', 'found', `${type.replace('_', ' ')} (manual research)`, first));
  }
  l.products = products(row.loan_types);
  l.lendsIn = list(row.states_lent_in).map((s) => s.toUpperCase()).filter((s) => /^[A-Z]{2}$/.test(s));
  if (row.activity_evidence) events.push(ev('activity', 'found', row.activity_evidence, urls.find((u) => ACTIVITY_PAGE.test(u)) || first));

  // Decision maker (one source: this list; the engine confirms it with a second one)
  const name = cleanName(row.contact_name);
  const personUrl = httpUrl(row.email_source) && PERSON_PAGE.test(row.email_source) ? row.email_source
    : urls.find((u) => PERSON_PAGE.test(u)) || httpUrl(row.direct_phone_source) || httpUrl(row.email_source) || first;
  if (name && name.includes(' ')) {
    const { firstName, lastName } = splitFullName(name);
    const person = { name, title: row.contact_title || null, firstName, lastName, confirmed: false, sources: [tagged(personUrl, `${layer}: name and title from the cited pages`)] };
    l.decisionMaker = person;
    l.people = [{ ...person }];
    events.push(ev('owner', 'found', `${name}${person.title ? `, ${person.title}` : ''}`, personUrl));
  } else if (row.contact_name) events.push(ev('owner', 'rejected', `"${row.contact_name}" is not a full name`, personUrl));

  // Phones: the direct line belongs to the named contact; the office line is the business number.
  const verified = /^(auto_ok|manual_ok)$/i.test(row.verify_status || '');
  const mkPhone = (raw, label, url) => {
    const p = toPhone(raw);
    if (!p) return null;
    const lab = String(label || '').toLowerCase() || null;
    return { ...p, type: lab === 'mobile' ? 'mobile' : p.type, label: lab, source, url: httpUrl(url) };
  };
  const direct = mkPhone(row.direct_phone, row.direct_phone_type, row.direct_phone_source);
  const office = mkPhone(row.office_phone, row.office_phone_type, row.office_phone_source);
  if (row.direct_phone && !direct) events.push(ev('owner_phone', 'rejected', `"${row.direct_phone}" is not a valid US number`, row.direct_phone_source));
  if (row.office_phone && !office) events.push(ev('business_phone', 'rejected', `"${row.office_phone}" is not a valid US number`, row.office_phone_source));
  if (direct && l.decisionMaker) {
    l.contacts.owner.phone = { ...direct, confidence: verified ? 'confirmed' : 'likely' };
    events.push(ev('owner_phone', verified ? 'confirmed' : 'found', `${direct.value} (${direct.label || 'type unknown'})${verified ? ', number seen on the cited page' : ''}`, direct.url));
  } else if (direct) {
    l.contacts.business.phones.push(direct);
    events.push(ev('business_phone', 'found', `${direct.value} (${direct.label || 'type unknown'}, no named contact)`, direct.url));
  }
  if (office && office.e164 !== direct?.e164) {
    l.contacts.business.phones.push(office);
    events.push(ev('business_phone', 'found', `${office.value} (${office.label || 'type unknown'})`, office.url));
  }

  // Email: only published ones with a source URL. Guessed patterns ('unverified') are never imported.
  const email = String(row.email || '').trim().toLowerCase();
  if (email) {
    const emailUrl = httpUrl(row.email_source);
    const status = String(row.email_status || '').toLowerCase();
    if (status !== 'published' || !emailUrl) {
      events.push(ev('owner_email', 'rejected', `${email}: ${status || 'no status'}${emailUrl ? '' : ', no source page'} - only emails published on a cited page are imported (no guesses)`, emailUrl));
    } else {
      const generic = isGenericEmail(email);
      const owner = !generic && l.decisionMaker && emailBelongsTo(email, { name }, [{ name }]);
      if (owner) {
        l.contacts.owner.email = { value: email, status: 'unknown', source: 'published', url: emailUrl, by: source };
        events.push(ev('owner_email', 'found', `${email} published on the cited page (mailbox not checked)`, emailUrl));
      } else {
        l.contacts.business.emails.push({ value: email, status: 'unknown', source: 'published', url: emailUrl, generic, by: source });
        events.push(ev('business_email', 'found', `${email} published on the cited page${generic ? ' (shared inbox)' : ''}`, emailUrl));
      }
    }
  }

  // LinkedIn
  const li = httpUrl(row.linkedin_url);
  if (li && /linkedin\.com\/company\//i.test(li)) { l.linkedin.company = { url: li, source, confidence: 'likely' }; events.push(ev('company_linkedin', 'found', li, li)); }
  else if (li && /linkedin\.com\/in\//i.test(li) && l.decisionMaker) { l.linkedin.owner = { url: li, source, confidence: 'likely' }; events.push(ev('owner_linkedin', 'found', li, li)); }

  // Marketing signals
  const ads = adsFrom(row, domain);
  if (ads) { l.signals.googleAds = ads; events.push(ev('google_ads', 'found', ads.evidence, ads.url)); }
  const site = siteFrom(row);
  if (site) { l.signals.site = { ...l.signals.site, ...site }; events.push(ev('marketing', 'found', [row.website_summary, row.marketing_notes].filter(Boolean).join(' - ') || 'website facts', website)); }
  const tags = tagsFrom(row);
  if (tags) l.signals.tags = { ...l.signals.tags, ...tags };
  const gbp = gbpFrom(row);
  if (gbp) { l.signals.gbp = gbp; events.push(ev('google_profile', 'found', `${gbp.reviews} Google reviews (manual count)`, null)); }

  // Pitch, compliance, lead source, the rest of the hand research
  const gaps = list(row.pitch_gaps).length ? String(row.pitch_gaps).split(/\s*\|\s*/).map((g) => g.replace(/^\s*\d+[.)]\s*/, '').trim()).filter(Boolean) : [];
  if (row.pitch_opener || gaps.length) l.pitch = { opener: row.pitch_opener || null, gaps, source };
  l.compliance = {
    dncStatus: row.dnc_status || 'not_scrubbed',
    callCompliance: row.call_compliance || null,
    emailOptOut: row.email_opt_out_note || null,
  };
  l.leadSource = LEAD_SOURCES.includes(row.lead_source) ? row.lead_source : (opts.leadSource || 'airosofts_db');
  l.manualResearch = {
    [source]: {
      source, leadId: row.lead_id || null, region: row.region || null, timezone: row.timezone || null,
      fitScore: numOrNull(row.fit_score), fitReason: row.fit_reason || null,
      activityEvidence: row.activity_evidence || null, activityUrl: urls.find((u) => ACTIVITY_PAGE.test(u)) || null,
      nmlsId: row.nmls_id || null, size: row.approx_size && row.approx_size !== 'unknown' ? row.approx_size : null,
      pitchOpener: row.pitch_opener || null, pitchGaps: gaps,
      googleAds: { status: row.google_ads_status || null, live30d: numOrNull(row.google_ads_live_30d), advertiser: row.google_ads_advertiser || null, tagOnSite: yesNo(row.google_ads_tag_on_site) },
      reviewsNote: row.google_reviews && !/^not checked/i.test(row.google_reviews) ? row.google_reviews : null,
      website: { score: numOrNull(row.website_score), summary: row.website_summary || null, quality: row.site_quality || null, notes: row.marketing_notes || null, tracking: row.tracking_tools || null },
      verify: { status: row.verify_status || null, notes: row.verify_notes || null },
      dateFound: row.date_found || null,
      sourceUrls: urls,
    },
  };

  // Grade: the list's fit score (5 -> A, 4 -> B, 3 -> C) as the initial grade; our scorer's points and reasons beside it.
  const fit = numOrNull(row.fit_score);
  const r = computeScore(l);
  const fitGrade = FIT_GRADE[fit] || null;
  const grade = opts.gradeMode === 'engine' ? r.grade : fitGrade || r.grade;
  l.score = {
    grade, points: r.points,
    reasons: [`initial grade ${fitGrade || '-'} from the manual fit score ${fit ?? '-'}/5 (${source})`, `engine grade on the imported facts: ${r.grade} (${r.points} points)`, ...r.reasons, ...r.caps.map((c) => `C: ${c}`)],
    whyFit: row.fit_reason || null, whySource: 'manual', engine: { grade: r.grade, points: r.points }, initial: fitGrade,
  };
  events.push(ev('grade', 'found', `grade ${grade}: manual fit ${fit ?? '-'}/5; engine ${r.grade} (${r.points} points)`, null));
  l.notes = [`Imported from ${layer}${row.lead_id ? ` (lead ${row.lead_id})` : ''} on ${now.slice(0, 10)}`];
  for (const e of events) trace(l, e);
  return { lender: l, skipped: null };
}

// ---------- de-duplication ----------

/** Phones (10 digits) of a lender_leads row: summary columns, the csv row's phone lists, the record's contacts. */
export function rowPhones(row) {
  const c = row?.contacts || row?.data?.contacts || {};
  const csv = row?.csv || {};
  const all = [row?.phone, row?.owner_phone, csv.Phone, csv['Owner Phone'], csv['Business Phone'], ...String(csv['All Business Phones'] || '').split(';'),
    c.owner?.phone?.e164, c.owner?.phone?.value, ...(c.business?.phones || []).flatMap((p) => [p?.e164, p?.value])];
  return [...new Set(all.map(phone10).filter(Boolean))];
}
export function lenderPhones(l) {
  const c = l?.contacts || {};
  return [...new Set([c.owner?.phone, ...(c.business?.phones || [])].map((p) => phone10(p?.e164 || p?.value)).filter(Boolean))];
}

/** Index of our rows: by root domain (domain, website, id) and by every phone. */
export function buildIndex(ourRows = []) {
  const byDomain = new Map(); const byPhone = new Map();
  for (const r of ourRows) {
    for (const d of new Set([r.domain, r.website, r.id].map(rootDomainOf).filter((x) => x && x.includes('.')))) if (!byDomain.has(d)) byDomain.set(d, r);
    for (const p of rowPhones(r)) if (!byPhone.has(p)) byPhone.set(p, r);
  }
  return { byDomain, byPhone };
}

/** Our row for an imported lender: { row, by: 'domain'|'phone', conflict? } or null. */
export function findMatch(index, l) {
  const d = l.domain && index.byDomain.get(l.domain);
  const phones = lenderPhones(l);
  const p = phones.map((x) => index.byPhone.get(x)).find(Boolean);
  if (d) return { row: d, by: 'domain', conflict: p && p.id !== d.id ? p.id : null };
  if (p) return { row: p, by: 'phone', conflict: null };
  return null;
}

// ---------- merge (only missing fields) ----------

const clone = (v) => (v == null || typeof v !== 'object' ? v : JSON.parse(JSON.stringify(v)));
const get = (o, path) => path.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);
function set(o, path, v) {
  const keys = path.split('.');
  let x = o;
  for (const k of keys.slice(0, -1)) { if (x[k] == null || typeof x[k] !== 'object') x[k] = {}; x = x[k]; }
  x[keys[keys.length - 1]] = v;
}
const traceKey = (e) => `${e.stage}|${e.field}|${e.layer}|${e.result}|${e.detail}|${e.url}`;

const FILL = ['company', 'website', 'type', 'products', 'lendsIn', 'linkedin.company', 'signals.gbp', 'pitch', 'compliance'];
const SITE_KEYS = ['reachable', 'https', 'mobileViewport', 'hasForm', 'copyrightYear', 'platform', 'builder', 'loadSeconds', 'pages', 'llmsTxt', 'hasChat', 'chatWidget'];

/**
 * Fill ours' empty fields from theirs. Never replaces a value we have (confirmed or not); unions phones, emails,
 * people, sources, notes and the research trail. Returns { merged, fields } (fields = what was added).
 */
export function mergeMissing(ours, theirs) {
  const out = clone(ours) || {};
  const fields = [];
  if (!theirs) return { merged: out, fields };
  const fill = (path) => {
    const b = get(theirs, path);
    if (isEmpty(get(out, path)) && !isEmpty(b)) { set(out, path, clone(b)); fields.push(path); return true; }
    return false;
  };
  for (const p of FILL) {
    if (p === 'type' && out.type && out.type !== 'unknown') continue;
    if (fill(p) && p === 'type') out.typeEvidence = clone(theirs.typeEvidence);
  }
  if (out.website && !out.domain) out.domain = rootDomainOf(out.website);

  // HQ: state first; a city only when the states agree.
  out.hq = out.hq || {};
  const th = theirs.hq || {};
  if (!out.hq.state && th.state) { out.hq.state = th.state; out.hq.city = out.hq.city || th.city || null; out.hq.source = out.hq.source || th.source; out.hq.url = out.hq.url || th.url || null; fields.push('hq'); }
  else if (!out.hq.city && th.city && out.hq.state === th.state) { out.hq.city = th.city; fields.push('hq.city'); }

  // Decision maker: fill when we have none; same person -> keep both sources (and fill an empty title).
  const dm = theirs.decisionMaker;
  let samePerson = !dm?.name; // their owner contacts belong to our decision maker (or there is no named person)
  if (dm?.name) {
    if (!out.decisionMaker) { out.decisionMaker = clone(dm); fields.push('decisionMaker'); samePerson = true; }
    else if (sameName(out.decisionMaker.name, dm.name)) {
      samePerson = true;
      const before = (out.decisionMaker.sources || []).length;
      out.decisionMaker.sources = unionSources(out.decisionMaker.sources, dm.sources);
      if (out.decisionMaker.sources.length > before) fields.push('decisionMaker.sources');
      if (!out.decisionMaker.title && dm.title) { out.decisionMaker.title = dm.title; fields.push('decisionMaker.title'); }
    }
  }
  const people = out.people || [];
  for (const p of theirs.people || []) {
    const i = people.findIndex((x) => sameName(x.name, p.name) || normName(x.name) === normName(p.name));
    if (i < 0) { people.push(clone(p)); if (!fields.includes('people')) fields.push('people'); }
    else people[i] = { ...people[i], title: people[i].title || p.title || null, sources: unionSources(people[i].sources, p.sources) };
  }
  out.people = people;

  // Contacts
  out.contacts = out.contacts || {};
  out.contacts.owner = out.contacts.owner || { email: null, phone: null };
  out.contacts.business = out.contacts.business || { emails: [], phones: [], whatsapp: [] };
  // Their contact's direct line / email / LinkedIn: owner fields only when it is the same person as ours;
  // otherwise the number and address are still real company contacts (kept with whose they are).
  const theirEmail = realOwnerEmail(theirs);
  const theirPhone = theirs.contacts?.owner?.phone;
  const extraPhones = []; const extraEmails = [];
  if (samePerson) {
    if (theirEmail && !realOwnerEmail(out)) { out.contacts.owner.email = clone(theirEmail); fields.push('contacts.owner.email'); }
    else if (theirEmail) extraEmails.push(theirEmail);
    if (theirPhone && isEmpty(out.contacts.owner.phone)) { out.contacts.owner.phone = clone(theirPhone); fields.push('contacts.owner.phone'); }
    else if (theirPhone) extraPhones.push(theirPhone);
    if (theirs.linkedin?.owner && isEmpty(out.linkedin?.owner)) { set(out, 'linkedin.owner', clone(theirs.linkedin.owner)); fields.push('linkedin.owner'); }
  } else {
    if (theirEmail) extraEmails.push({ ...theirEmail, who: dm.name });
    if (theirPhone) extraPhones.push({ ...theirPhone, who: dm.name });
  }
  const have = new Set(lenderPhones(out));
  const bp = out.contacts.business.phones || (out.contacts.business.phones = []);
  for (const p of [...extraPhones, ...(theirs.contacts?.business?.phones || [])]) {
    const d = phone10(p.e164 || p.value);
    if (d && !have.has(d)) { bp.push(clone(p)); have.add(d); if (!fields.includes('contacts.business.phones')) fields.push('contacts.business.phones'); }
  }
  const be = out.contacts.business.emails || (out.contacts.business.emails = []);
  for (const e of [...extraEmails, ...(theirs.contacts?.business?.emails || [])]) {
    if (e?.value && !be.some((x) => String(x.value).toLowerCase() === e.value.toLowerCase()) && String(out.contacts.owner.email?.value || '').toLowerCase() !== e.value.toLowerCase()) {
      be.push(clone(e)); if (!fields.includes('contacts.business.emails')) fields.push('contacts.business.emails');
    }
  }

  // Signals: Google Ads only when ours is unknown; website facts one by one; tags when we have none.
  out.signals = out.signals || {};
  if (out.signals.googleAds?.running == null && theirs.signals?.googleAds?.running != null) { out.signals.googleAds = clone(theirs.signals.googleAds); fields.push('signals.googleAds'); }
  const ts = theirs.signals?.site || {};
  out.signals.site = out.signals.site || {};
  const siteAdded = SITE_KEYS.filter((k) => out.signals.site[k] == null && ts[k] != null);
  for (const k of siteAdded) out.signals.site[k] = clone(ts[k]);
  if (siteAdded.length) fields.push(`signals.site (${siteAdded.join(', ')})`);
  const tg = theirs.signals?.tags;
  if (tg && isEmpty(out.signals.tags)) { out.signals.tags = clone(tg); fields.push('signals.tags'); }

  // Grade only when we have none.
  if (!out.score?.grade && theirs.score?.grade) { out.score = clone(theirs.score); fields.push('score'); }

  // Always kept side by side: the hand research (per source), where it came from, notes, the trail.
  const mr = { ...(out.manualResearch || {}) };
  for (const [k, v] of Object.entries(theirs.manualResearch || {})) if (!mr[k]) { mr[k] = clone(v); fields.push(`manualResearch.${k}`); }
  if (Object.keys(mr).length) out.manualResearch = mr;
  if (!out.leadSource && theirs.leadSource) out.leadSource = theirs.leadSource;
  out.discoveredFrom = unionSources(out.discoveredFrom, theirs.discoveredFrom);
  out.notes = [...new Set([...(out.notes || []), ...(theirs.notes || [])])];
  const seen = new Set((out.trace || []).map(traceKey));
  const add = (theirs.trace || []).filter((e) => !seen.has(traceKey(e)));
  if (add.length) out.trace = [...(out.trace || []), ...clone(add)];
  return { merged: out, fields: fields.filter((f) => !f.startsWith('manualResearch')).concat(fields.filter((f) => f.startsWith('manualResearch'))) };
}

// ---------- plan ----------

/**
 * Plan an import: { parsed, inserts: [{ lender, ref }], merges: [{ ref, ourId, by, fields, lender, conflict }],
 * skipped: [{ ref, company, reason }] }. ourRows: lender_leads rows (id, domain, website, phone, owner_phone,
 * blocked, contacts|data). Nothing is written.
 */
export function planImport(csvRows, ourRows, opts = {}) {
  const index = buildIndex(ourRows);
  const inserts = []; const merges = []; const skipped = [];
  const seenIds = new Map(); const mergedInto = new Map();
  for (const row of csvRows) {
    const ref = row.lead_id || row.company || '?';
    const { lender, skipped: why } = rowToLender(row, opts);
    if (!lender) { skipped.push({ ref, company: row.company || null, reason: why }); continue; }
    const m = findMatch(index, lender);
    if (m) {
      if (m.row.blocked) { skipped.push({ ref, company: lender.company, reason: `matches our lead ${m.row.id} by ${m.by}, which we blocked (${m.row.blocked})` }); continue; }
      if (mergedInto.has(m.row.id)) { skipped.push({ ref, company: lender.company, reason: `duplicate in the CSV: ${mergedInto.get(m.row.id)} already merges into ${m.row.id}` }); continue; }
      mergedInto.set(m.row.id, ref);
      merges.push({ ref, company: lender.company, ourId: m.row.id, ourCompany: m.row.company || null, ourGrade: m.row.grade || null, by: m.by, conflict: m.conflict, lender });
      continue;
    }
    if (seenIds.has(lender.id)) { skipped.push({ ref, company: lender.company, reason: `duplicate in the CSV (same id as ${seenIds.get(lender.id)})` }); continue; }
    const dupPhone = lenderPhones(lender).find((p) => inserts.some((x) => lenderPhones(x.lender).includes(p)));
    if (dupPhone) { skipped.push({ ref, company: lender.company, reason: `duplicate in the CSV (phone ${dupPhone} already in another row)` }); continue; }
    seenIds.set(lender.id, ref);
    inserts.push({ ref, lender });
  }
  return { parsed: csvRows.length, inserts, merges, skipped };
}
