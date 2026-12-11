// Re-enrich leads we already have (job option `enrich`): load not-blocked leads of a workspace from the Lead Finder
// DB, rebuild each lender record from `data`, and run signals, score, people, contacts, rescore, grok and rank again
// for them (qualify only when a record was never qualified). Focus: accurate owner contacts.
//
// Merge rule (mergeEnriched): new evidence adds, old evidence stays. A re-run never erases an owner, email, phone,
// LinkedIn, WhatsApp, import fact, Grok activity or Grok answer it did not find again. Old evidence goes only when
// the new run proves it wrong with a cited source: a confirmed (2 independent sources) different owner replaces an
// unconfirmed one; a mail server rejecting the very address marks it invalid. Pure: no network, no DB.
import { newLender, isEmpty, sameName, unionSources, normName, MANUAL_SOURCE } from './schema.js';
import { realOwnerEmail, whatsappNumbers } from './export.js';
import { applyResearch } from './research.js';

export const ENRICH_GRADES = ['A', 'B', 'C'];
export const ENRICH_MISSING = ['owner', 'owner_email', 'owner_phone', 'owner_linkedin', 'whatsapp', 'signals'];
export const ENRICH_DEFAULTS = { grades: ['A', 'B'], runs: null, missing: [], staleDays: 7, limit: 100 };
// Stages a re-enrich runs again (qualify only for records never qualified; discover never).
export const ENRICH_RERUN = ['signals', 'score', 'people', 'contacts', 'rescore', 'grok'];

const clone = (v) => (v == null || typeof v !== 'object' ? v : JSON.parse(JSON.stringify(v)));
const list = (v) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);

/** Validate the `enrich` job option. Returns { value } or { error }. */
export function enrichOptions(raw) {
  if (raw === true) raw = {};
  if (!raw || typeof raw !== 'object') return { error: 'enrich must be an object' };
  const grades = raw.grades == null ? [...ENRICH_DEFAULTS.grades] : [...new Set(list(raw.grades).map((g) => g.toUpperCase()))];
  if (!grades.length || grades.some((g) => !ENRICH_GRADES.includes(g))) return { error: 'enrich.grades must be some of A, B, C.' };
  const missing = [...new Set(list(raw.missing))];
  const bad = missing.find((m) => !ENRICH_MISSING.includes(m));
  if (bad) return { error: `enrich.missing: unknown "${bad}" (one of ${ENRICH_MISSING.join(', ')}).` };
  const runs = raw.runs == null || raw.runs === '' ? null : String(raw.runs).trim().slice(0, 80) || null;
  const sd = Number(raw.staleDays);
  const staleDays = raw.staleDays == null || raw.staleDays === '' ? ENRICH_DEFAULTS.staleDays : Number.isFinite(sd) && sd >= 0 ? Math.min(365, Math.floor(sd)) : null;
  if (staleDays == null) return { error: 'enrich.staleDays must be 0 or more days.' };
  const lim = Number(raw.limit);
  const limit = raw.limit == null || raw.limit === '' ? ENRICH_DEFAULTS.limit : Number.isFinite(lim) && lim >= 1 ? Math.min(1000, Math.floor(lim)) : null;
  if (limit == null) return { error: 'enrich.limit must be 1 or more.' };
  return { value: { grades, runs, missing, staleDays, limit } };
}

// ---------- what a lead lacks ----------

const ownerWhatsApp = (l) => Boolean(l?.contacts?.owner?.whatsapp?.e164 || l?.contacts?.owner?.whatsapp?.value);

/** The `missing` keys that apply to a lender record (in ENRICH_MISSING order). */
export function leadMissing(l) {
  const out = [];
  if (!l?.decisionMaker?.name || !l.decisionMaker.confirmed) out.push('owner');
  if (!realOwnerEmail(l)) out.push('owner_email');
  if (!l?.contacts?.owner?.phone) out.push('owner_phone');
  if (!l?.linkedin?.owner?.url) out.push('owner_linkedin');
  if (!ownerWhatsApp(l) && !whatsappNumbers(l).length) out.push('whatsapp');
  const s = l?.signals || {};
  if (s.googleAds?.running == null || !s.traffic?.tier || !(s.gbp || s.gbpChecked)) out.push('signals');
  return out;
}

// ---------- DB row -> lender record ----------

const imported = (row) => MANUAL_SOURCE.test(String(row?.run_name || '')) || (row?.data?.imports || []).length > 0;

/**
 * A lender record from a lender_leads row: the stored `data` when it holds the record, else one built from the
 * summary columns (same conventions as importCsv: every fact keeps where it came from; no owner email without a
 * page or a mailbox check).
 */
export function recordFromRow(row) {
  const d = row?.data && typeof row.data === 'object' ? clone(row.data) : {};
  const src = row?.run_name || 'lead_finder_db';
  const url = row?.website || null;
  const fromCols = {
    id: row?.id, company: row?.company || null, domain: row?.domain || null, website: row?.website || null,
    hq: { city: row?.city || null, state: row?.state || null, address: null },
    lendsIn: Array.isArray(row?.lends_in) ? row.lends_in : [],
    type: row?.type || 'unknown',
    score: { grade: row?.grade || null, points: row?.points ?? null, reasons: [], whyFit: row?.why_fit || null },
  };
  if (row?.owner_name && String(row.owner_name).includes(' ')) {
    const [firstName, ...rest] = String(row.owner_name).trim().split(/\s+/);
    const person = { name: row.owner_name, title: row.owner_title || null, firstName, lastName: rest.pop() || null, confirmed: Boolean(row.owner_confirmed), sources: [{ source: src, url, detail: row.owner_title || null }] };
    fromCols.decisionMaker = person;
    fromCols.people = [{ name: person.name, title: person.title, sources: clone(person.sources) }];
  }
  const contacts = { business: { emails: [], phones: [], whatsapp: [] }, owner: { email: null, phone: null } };
  if (row?.phone) contacts.business.phones.push({ value: row.phone, e164: /^\+\d+$/.test(row.phone) ? row.phone : null, source: src, url });
  if (row?.email) contacts.business.emails.push({ value: String(row.email).toLowerCase(), status: 'unknown', source: src, url });
  if (row?.owner_phone && fromCols.decisionMaker) contacts.owner.phone = { value: row.owner_phone, e164: /^\+\d+$/.test(row.owner_phone) ? row.owner_phone : null, source: src, url, confidence: 'likely' };
  // Owner email from the column only when the mail server confirmed it (no page to cite otherwise).
  if (row?.owner_email && row.owner_email_status === 'verified') contacts.owner.email = { value: row.owner_email, status: 'verified', source: src, url: null };
  fromCols.contacts = contacts;
  if (row?.owner_linkedin && fromCols.decisionMaker) fromCols.linkedin = { company: null, owner: { url: row.owner_linkedin, confidence: 'likely', source: src } };
  // The stored record wins; columns only fill what it lacks.
  const base = newLender(fromCols);
  const rec = d.id || d.company ? newLender(d) : base;
  if (d.id || d.company) {
    for (const k of ['company', 'domain', 'website', 'lendsIn', 'decisionMaker', 'people']) if (isEmpty(rec[k]) && !isEmpty(base[k])) rec[k] = clone(base[k]);
    if (!rec.hq?.state && base.hq.state) rec.hq = { ...rec.hq, city: rec.hq?.city || base.hq.city, state: base.hq.state };
    if (!rec.score?.grade && base.score.grade) rec.score = { ...rec.score, ...base.score };
    const c = rec.contacts;
    if (!c.business.phones?.length && base.contacts.business.phones.length) c.business.phones = base.contacts.business.phones;
    if (!c.business.emails?.length && base.contacts.business.emails.length) c.business.emails = base.contacts.business.emails;
    if (!c.owner?.phone && base.contacts.owner.phone && rec.decisionMaker) c.owner.phone = base.contacts.owner.phone;
    if (!realOwnerEmail(rec) && base.contacts.owner.email) c.owner.email = base.contacts.owner.email;
    if (!rec.linkedin?.owner && base.linkedin?.owner && rec.decisionMaker) rec.linkedin = { ...rec.linkedin, owner: base.linkedin.owner };
  }
  rec.id = row?.id || rec.id;
  return rec;
}

/**
 * Get a stored record ready to run again: the stages to re-run lose their stamps (qualify keeps its stamp when the
 * record was qualified), hand-research people carry their title on the source (so the people stage reads it as a
 * leadership title and uses the name to search for confirmations). Mutates and returns the record.
 */
export function prepareSeed(l, now = new Date().toISOString()) {
  const st = { ...(l.stages || {}) };
  for (const s of ENRICH_RERUN) st[s] = null;
  if (!st.qualify) st.qualify = null;
  st.discover = st.discover || now;
  l.stages = st;
  for (const p of l.people || []) {
    for (const s of p.sources || []) if (MANUAL_SOURCE.test(String(s.source || '')) && !s.detail && p.title) s.detail = p.title;
  }
  if (l.decisionMaker && !(l.people || []).some((p) => sameName(p.name, l.decisionMaker.name))) {
    l.people = [...(l.people || []), { name: l.decisionMaker.name, title: l.decisionMaker.title || null, sources: (l.decisionMaker.sources || []).map((s) => ({ ...s, detail: s.detail || l.decisionMaker.title || null })) }];
  }
  return l;
}

// ---------- which leads ----------

const GRADE_ORDER = { A: 0, B: 1, C: 2 };
const DAY = 86400000;

/**
 * Pick the leads to re-enrich from lender_leads rows (with `data`). opts = enrichOptions().value.
 * Not blocked; grade in grades; run_name starts with `runs` (or a stored import from it); lacks one of `missing`
 * (any when empty); not enriched in the last staleDays. Order: grade (A first), then most missing, then points.
 * Returns [{ row, lender, missing }].
 */
export function selectSeeds(rows, opts, now = new Date()) {
  const o = { ...ENRICH_DEFAULTS, ...(opts || {}) };
  const t = now instanceof Date ? now.getTime() : Date.parse(now);
  const prefix = o.runs ? String(o.runs).toLowerCase() : null;
  const out = [];
  for (const row of rows || []) {
    if (row.blocked || row.data?.blocked) continue;
    const lender = recordFromRow(row);
    const grade = row.grade || lender.score?.grade || null;
    if (!o.grades.includes(grade)) continue;
    if (prefix && !String(row.run_name || '').toLowerCase().startsWith(prefix)
      && !(row.data?.imports || []).some((i) => String(i?.source || '').toLowerCase().startsWith(prefix))) continue;
    const at = Date.parse(row.data?.enrichment?.enrichedAt || '');
    if (o.staleDays > 0 && Number.isFinite(at) && t - at < o.staleDays * DAY) continue;
    const missing = leadMissing(lender);
    const targeted = o.missing.length ? missing.filter((m) => o.missing.includes(m)) : missing;
    if (o.missing.length && !targeted.length) continue;
    out.push({ row, lender, missing, targeted, grade });
  }
  out.sort((a, b) => ((GRADE_ORDER[a.grade] ?? 3) - (GRADE_ORDER[b.grade] ?? 3)) || (b.targeted.length - a.targeted.length)
    || ((b.row.points ?? -1e9) - (a.row.points ?? -1e9)) || String(a.row.company || a.row.id).localeCompare(String(b.row.company || b.row.id)));
  return out.slice(0, o.limit).map(({ row, lender, missing }) => ({ row, lender, missing }));
}

/** Seeds ready for the pipeline: { seeds, baseline: Map(id -> stored record) }. */
export function seedsFromRows(rows, opts, now = new Date()) {
  const picked = selectSeeds(rows, opts, now);
  const baseline = new Map();
  const seeds = [];
  for (const { lender } of picked) {
    baseline.set(lender.id, clone(lender));
    seeds.push(prepareSeed(lender, now instanceof Date ? now.toISOString() : String(now)));
  }
  return { seeds, baseline, picked };
}

// ---------- merge ----------

/** Fill empty values of `out` from `old`, `depth` levels down (objects only; arrays are values). */
function fillEmpty(out, old, depth = 1) {
  if (!old || typeof old !== 'object' || Array.isArray(old)) return out;
  const o = out && typeof out === 'object' && !Array.isArray(out) ? out : {};
  for (const [k, v] of Object.entries(old)) {
    if (isEmpty(v)) continue;
    if (isEmpty(o[k])) o[k] = clone(v);
    else if (depth > 0 && o[k] && typeof o[k] === 'object' && !Array.isArray(o[k]) && typeof v === 'object' && !Array.isArray(v)) fillEmpty(o[k], v, depth - 1);
  }
  return o;
}

const phoneKey = (p) => (typeof p === 'string' ? p : p?.e164 || String(p?.value || '').replace(/\D/g, ''));
function unionBy(a = [], b = [], key) {
  const out = [...(a || []).map(clone)];
  for (const x of b || []) { const k = key(x); if (k && !out.some((y) => key(y) === k)) out.push(clone(x)); }
  return out;
}
function unionPeople(a = [], b = []) {
  const out = (a || []).map(clone);
  for (const p of b || []) {
    const i = out.findIndex((x) => sameName(x.name, p.name) || normName(x.name) === normName(p.name));
    if (i < 0) out.push(clone(p));
    else out[i] = { ...out[i], title: out[i].title || p.title || null, sources: unionSources(out[i].sources, p.sources) };
  }
  return out;
}
const emailRank = (e) => (!e ? 0 : e.status === 'verified' ? 3 : e.status === 'invalid' ? 0 : realOwnerEmail({ contacts: { owner: { email: e } } }) ? 2 : 1);
const phoneRank = (p) => (!p ? 0 : p.confidence === 'confirmed' ? 2 : 1);
const liRank = (x) => (!x?.url ? 0 : x.confidence === 'confirmed' ? 2 : 1);

/** Short labels of what a lead has (for "what this enrichment added"). */
export function enrichFacts(l) {
  const f = new Set();
  if (l?.decisionMaker?.name) f.add('owner name');
  if (l?.decisionMaker?.confirmed) f.add('owner confirmed');
  if (realOwnerEmail(l)) f.add('owner email');
  if (l?.contacts?.owner?.email?.status === 'verified') f.add('owner email verified');
  if (l?.contacts?.owner?.phone) f.add('owner phone');
  if (l?.contacts?.owner?.phone?.confidence === 'confirmed') f.add('owner phone confirmed');
  if (l?.linkedin?.owner?.url) f.add('owner LinkedIn');
  if (l?.linkedin?.owner?.confidence === 'confirmed') f.add('owner LinkedIn confirmed');
  if (ownerWhatsApp(l)) f.add('owner WhatsApp');
  if (whatsappNumbers(l).length) f.add('WhatsApp');
  if ((l?.contacts?.business?.phones || []).length) f.add('business phone');
  if ((l?.contacts?.business?.emails || []).some((e) => e.status !== 'invalid')) f.add('business email');
  if (l?.linkedin?.company?.url) f.add('company LinkedIn');
  if (l?.signals?.gbp?.reviews != null) f.add('reviews');
  if (l?.signals?.traffic?.tier) f.add('traffic');
  if (l?.signals?.googleAds?.running != null) f.add('Google Ads status');
  if (l?.grok?.checkedAt) f.add('Grok check');
  return f;
}

/**
 * Merge a re-researched record (fresh) over the stored one (old). Returns { merged, added, notes }.
 * added: short labels of facts the stored record did not have; notes: kept conflicts / replacements.
 */
export function mergeEnriched(old, fresh) {
  if (!old) return { merged: clone(fresh), added: [...enrichFacts(fresh)], notes: [] };
  if (!fresh) return { merged: clone(old), added: [], notes: [] };
  const out = clone(fresh);
  const notes = [];
  const SPECIAL = new Set(['decisionMaker', 'people', 'contacts', 'linkedin', 'trace', 'score', 'research', 'stages', 'enrichment', 'grok', 'signals', 'notes', 'discoveredFrom', 'imports', 'grokActivity', 'manualResearch', 'blocked', 'rank']);
  for (const [k, v] of Object.entries(old)) if (!SPECIAL.has(k) && isEmpty(out[k]) && !isEmpty(v)) out[k] = clone(v);
  for (const k of ['hq', 'socials', 'ownerSocials', 'typeEvidence', 'activity', 'nmls', 'pitch', 'compliance']) if (old[k] && out[k]) fillEmpty(out[k], old[k], 1);
  out.signals = fillEmpty(out.signals || {}, old.signals, 2);
  out.discoveredFrom = unionSources(out.discoveredFrom, old.discoveredFrom);
  out.notes = [...new Set([...(out.notes || []), ...(old.notes || [])])];
  out.imports = unionBy(old.imports, out.imports, (i) => i?.source);
  if (!out.imports.length) delete out.imports;
  const ga = unionBy(old.grokActivity, out.grokActivity, (e) => e?.url || JSON.stringify(e));
  if (ga.length) out.grokActivity = ga;
  if (old.manualResearch || out.manualResearch) out.manualResearch = { ...(old.manualResearch || {}), ...(out.manualResearch || {}) };
  out.grok = fresh.grok?.checkedAt ? clone(fresh.grok) : clone(old.grok || fresh.grok || null);
  if (!out.score?.grade && old.score?.grade) out.score = clone(old.score);
  out.blocked = fresh.blocked || null;
  // Stamps: the new run's (a stage it cleared to run again stays cleared); stages it never knew come from the old record.
  out.stages = { ...(old.stages || {}), ...(fresh.stages || {}) };
  // Research trail: the new run's events, plus old events of stages that did not run now (import, grok answer, ...).
  const ran = new Set((fresh.trace || []).map((e) => e.stage));
  out.trace = [...(fresh.trace || []), ...(old.trace || []).filter((e) => !ran.has(e.stage))].slice(-600);

  // People: every person seen by either run (their sources unioned).
  out.people = unionPeople(fresh.people, old.people);

  // Decision maker: a different person replaces ours only when the new run confirms them and ours was not.
  const od = old.decisionMaker; const nd = fresh.decisionMaker;
  let ownerChanged = false;
  if (!nd && od) out.decisionMaker = clone(od);
  else if (nd && od) {
    if (sameName(nd.name, od.name)) {
      out.decisionMaker = { ...clone(od), ...clone(nd), title: nd.title || od.title || null, sources: unionSources(nd.sources, od.sources), confirmed: Boolean(nd.confirmed || od.confirmed) };
    } else if (nd.confirmed && !od.confirmed) {
      ownerChanged = true;
      notes.push(`enrich: owner changed from ${od.name} (one source) to ${nd.name} (confirmed by 2 independent sources)`);
    } else {
      out.decisionMaker = clone(od);
      notes.push(`enrich: new run named ${nd.name}${nd.title ? ` (${nd.title})` : ''}; kept ${od.name}${od.confirmed ? ' (confirmed)' : ''} until a second source confirms the change`);
    }
  }
  const dmName = out.decisionMaker?.name || null;

  // Contacts
  const oc = old.contacts || {}; const nc = fresh.contacts || {};
  const c = out.contacts = clone(nc) || {};
  c.business = c.business || {}; c.owner = c.owner || { email: null, phone: null };
  c.business.phones = unionBy(nc.business?.phones, oc.business?.phones, phoneKey);
  c.business.emails = unionBy(nc.business?.emails, oc.business?.emails, (e) => String(e?.value || '').toLowerCase());
  c.business.whatsapp = unionBy(nc.business?.whatsapp, oc.business?.whatsapp, phoneKey);
  const oo = oc.owner || {}; const no = nc.owner || {};
  const toBusiness = (kind, x, who) => {
    if (!x) return;
    const tagged = { ...clone(x), who: x.who || who || null };
    if (kind === 'email') c.business.emails = unionBy(c.business.emails, [tagged], (e) => String(e?.value || '').toLowerCase());
    else if (kind === 'phone') c.business.phones = unionBy(c.business.phones, [tagged], phoneKey);
    else c.business.whatsapp = unionBy(c.business.whatsapp, [tagged], phoneKey);
  };
  if (ownerChanged) {
    // The old owner's contacts are still real numbers / addresses at the company: kept, with whose they were.
    if (realOwnerEmail({ contacts: { owner: { email: oo.email } } }) && oo.email?.value !== no.email?.value) toBusiness('email', oo.email, od.name);
    if (oo.phone && phoneKey(oo.phone) !== phoneKey(no.phone)) toBusiness('phone', oo.phone, od.name);
    if (oo.whatsapp && phoneKey(oo.whatsapp) !== phoneKey(no.whatsapp)) toBusiness('whatsapp', oo.whatsapp, od.name);
  } else {
    // Email: the very address rejected by the mail server now = proven wrong. Otherwise the stronger wins; on a tie
    // ours stays and the other is kept as a company address.
    const oe = oo.email; const ne = no.email;
    if (oe && ne && String(oe.value).toLowerCase() === String(ne.value).toLowerCase()) {
      c.owner.email = ne.status === 'invalid' ? clone(ne) : { ...clone(oe), ...clone(ne), url: ne.url || oe.url || null, source: emailRank(ne) >= emailRank(oe) ? ne.source : oe.source, status: ne.status === 'unknown' && oe.status && oe.status !== 'unknown' ? oe.status : ne.status };
    } else if (oe && emailRank(oe) > 0 && (!ne || emailRank(ne) === 0 || emailRank(oe) >= emailRank(ne))) {
      c.owner.email = clone(oe);
      if (ne && emailRank(ne) > 1) { toBusiness('email', ne, dmName); notes.push(`enrich: also found ${ne.value} for the owner (kept ${oe.value})`); }
    } else if (oe && ne && emailRank(oe) > 1) toBusiness('email', oe, dmName);
    // Phone and WhatsApp: same rule (confirmed beats likely; tie -> ours stays).
    for (const k of ['phone', 'whatsapp']) {
      const a = oo[k]; const b = no[k];
      if (!a) continue;
      if (!b) { c.owner[k] = clone(a); continue; }
      if (phoneKey(a) === phoneKey(b)) { c.owner[k] = { ...clone(a), ...clone(b), confidence: phoneRank(a) > phoneRank(b) ? a.confidence : b.confidence }; continue; }
      if (k === 'whatsapp' || phoneRank(a) >= phoneRank(b)) { c.owner[k] = clone(a); toBusiness(k, b, dmName); } else toBusiness(k, a, dmName);
    }
  }
  if (!c.owner.whatsapp) delete c.owner.whatsapp;

  // LinkedIn: confirmed beats likely; on a tie ours stays (the new one goes to the notes). A new owner brings their own.
  out.linkedin = { ...(clone(fresh.linkedin) || {}) };
  for (const k of ['owner', 'company']) {
    const a = old.linkedin?.[k]; const b = fresh.linkedin?.[k];
    if (k === 'owner' && ownerChanged) { out.linkedin.owner = clone(b || null); continue; }
    if (!a?.url) continue;
    if (!b?.url) out.linkedin[k] = clone(a);
    else if (b.url !== a.url && liRank(a) >= liRank(b)) { out.linkedin[k] = clone(a); notes.push(`enrich: ${k} LinkedIn also found ${b.url} (kept ${a.url})`); }
  }
  out.notes = [...new Set([...out.notes, ...notes])];
  applyResearch(out);
  const had = enrichFacts(old);
  const added = [...enrichFacts(out)].filter((f) => !had.has(f));
  if (ownerChanged) added.unshift(`owner changed to ${nd.name}`);
  return { merged: out, added, notes };
}

/**
 * Bookkeeping on the merged record: data.enrichment = { enrichedAt, runs, history: [{ at, run, added }] }.
 * A second sync of the same run (after a Grok answer) updates that run's entry instead of counting a new run.
 */
export function recordEnrichment(rec, { runName, added = [], now = new Date().toISOString() } = {}, previous = null) {
  const prev = previous || rec.enrichment || { enrichedAt: null, runs: 0, history: [] };
  const history = [...(prev.history || [])].map(clone);
  const last = history[history.length - 1];
  if (last && last.run === runName) {
    last.added = [...new Set([...(last.added || []), ...added])];
    last.at = now;
    rec.enrichment = { enrichedAt: now, runs: prev.runs || history.length, history };
  } else {
    history.push({ at: now, run: runName || null, added: [...new Set(added)] });
    rec.enrichment = { enrichedAt: now, runs: (prev.runs || 0) + 1, history: history.slice(-20) };
  }
  return rec.enrichment;
}

// ---------- coverage ----------

/** Owner-contact coverage of a workspace from lender_leads rows (with data). Blocked leads are left out. */
export function enrichCoverage(rows) {
  const kept = (rows || []).filter((r) => !r.blocked);
  const recs = kept.map((r) => recordFromRow(r));
  const n = (fn) => recs.filter(fn).length;
  return {
    total: kept.length,
    ownerName: n((l) => Boolean(l.decisionMaker?.name)),
    ownerConfirmed: n((l) => Boolean(l.decisionMaker?.confirmed)),
    ownerEmail: n((l) => Boolean(realOwnerEmail(l))),
    ownerEmailVerified: n((l) => l.contacts?.owner?.email?.status === 'verified'),
    ownerPhone: n((l) => Boolean(l.contacts?.owner?.phone)),
    ownerLinkedin: n((l) => Boolean(l.linkedin?.owner?.url)),
    whatsapp: n((l) => whatsappNumbers(l).length > 0),
    ownerWhatsapp: n((l) => ownerWhatsApp(l)),
    businessPhone: n((l) => (l.contacts?.business?.phones || []).length > 0),
    enriched: kept.filter((r) => r.data?.enrichment?.enrichedAt).length,
    imported: kept.filter(imported).length,
    lastEnrichedAt: kept.map((r) => r.data?.enrichment?.enrichedAt).filter(Boolean).sort().pop() || null,
  };
}
