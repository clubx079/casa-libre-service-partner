// Lender record shape + merge helpers shared by every lender-engine stage.
// Contract: ENGINE.md ("The lender record").
import { rootDomain } from '../extract.js';

export const STAGES = ['discover', 'qualify', 'signals', 'score', 'people', 'contacts', 'grok'];
export const LENDER_TYPES = ['direct_lender', 'broker', 'bank', 'credit_union', 'not_lender', 'unknown'];
// excluded: our client / our own sites; lender_board: already on the Lender Board export; excluded_area: HQ in Miami-Dade (Lender Board area).
export const BLOCK_REASONS = ['big_lender', 'bank', 'credit_union', 'broker', 'not_lender', 'duplicate', 'excluded', 'lender_board', 'excluded_area'];
// Kinds of activity evidence, strongest first (report §3.3): a dated funded deal, a recorded / published loan count
// (activity.byRegion), a license status (e.g. California DRE threshold broker list), recent site activity.
export const ACTIVITY_EVIDENCE = ['funded_deal', 'loan_count', 'license_status', 'site_recency'];
// Hand research lists (hamza_manual_*, imports): a person they name is evidence, never an independent confirmation.
export const MANUAL_SOURCE = /^(hamza_manual|manual|import)/i;
export const EMAIL_STATUSES = ['verified', 'risky', 'catch_all', 'guess', 'invalid', 'unknown'];

/** The record's ISO2 country ('US' when not set). */
export const lenderCountry = (l) => String(l?.country || 'US').toUpperCase();
/** True for the sources that only cover US companies (state registers, SEC, NMLS, AAPL, BiggerPockets, CA DRE). */
export const isUsRecord = (l) => lenderCountry(l) === 'US';
/** Trail detail for a US-only source skipped on a business elsewhere. */
export const usOnlyReason = (l) => `US-only source; business is in ${lenderCountry(l)}`;

const isPlainObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/** An empty lender record; `partial` is deep-merged over the defaults. */
export function newLender(partial = {}) {
  const base = {
    id: null,
    // ISO2 country of the business. Lender runs are US (the default); business searches set it from the location.
    // Phone parsing, page languages and US-only sources (registers, SEC, NMLS, AAPL, BiggerPockets) depend on it.
    country: 'US',
    company: null,
    domain: null,
    website: null,
    hq: { city: null, state: null, address: null },
    discoveredFrom: [],
    type: 'unknown',
    typeEvidence: { confidence: 0, reasons: [], url: null },
    products: [],
    blocked: null,
    activity: null,
    signals: {
      googleAds: { running: null, evidence: null, url: null },
      tags: { googleAds: null, ga4: null, gtm: null, metaPixel: null, linkedinInsight: null, other: [] },
      gbp: null,
      traffic: { tier: null, evidence: null },
      // organic: free-search visibility (signals/organic.js); metaAds: Grok's Meta Ad Library check;
      // marketing: one summary + verdict (signals/marketing.js). null = not checked yet.
      organic: null,
      metaAds: null,
      marketing: null,
      site: { reachable: null, https: null, hasPhone: null, hasForm: null, hasApply: null, copyrightYear: null, platform: null, issues: [] },
    },
    score: { grade: null, points: null, reasons: [], whyFit: null },
    decisionMaker: null,
    people: [],
    contacts: {
      business: { emails: [], phones: [], whatsapp: [] },
      owner: { email: null, phone: null },
    },
    linkedin: { company: null, owner: null },
    socials: { instagram: null, facebook: null, x: null, youtube: null, tiktok: null },
    grok: null,
    notes: [],
    stages: { discover: null, qualify: null, signals: null, score: null, people: null, contacts: null, grok: null },
  };
  const out = deepAssign(base, partial || {});
  if (!out.domain && out.website) out.domain = rootDomainOf(out.website);
  if (out.domain) out.domain = rootDomainOf(out.domain);
  if (!out.id) out.id = lenderId({ domain: out.domain, company: out.company, state: out.hq?.state });
  return out;
}

function deepAssign(target, src) {
  for (const [k, v] of Object.entries(src)) {
    if (v === undefined) continue;
    if (isPlainObject(v) && isPlainObject(target[k])) target[k] = deepAssign({ ...target[k] }, v);
    else target[k] = clone(v);
  }
  return target;
}

const clone = (v) => (v == null || typeof v !== 'object' ? v : JSON.parse(JSON.stringify(v)));

// ---------- ids, domains, names ----------

const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac']);

/** Registrable root domain ("https://apply.www.AcmeLending.com/x" -> "acmelending.com"); null if not a URL. */
export function rootDomainOf(url) {
  if (!url) return null;
  const host = rootDomain(String(url).trim());
  if (!host || !host.includes('.') || /^\d+(\.\d+){3}$/.test(host)) return host || null;
  const parts = host.split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const tld = parts[parts.length - 1];
  const sld = parts[parts.length - 2];
  const keep = tld.length === 2 && SECOND_LEVEL.has(sld) ? 3 : 2;
  return parts.slice(-keep).join('.');
}

export const slug = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

const COMPANY_SUFFIX = /\b(llc|l\.l\.c|inc|incorporated|corp|corporation|co|company|ltd|lp|llp|pllc|group|holdings)\b\.?/g;

/** Company name for comparisons: lowercase, no punctuation/legal suffixes. */
export function normCompany(name) {
  return String(name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, ' and ')
    .replace(/[.,'’]/g, '').replace(COMPANY_SUFFIX, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Stable id: root domain, else slug(company)+state. */
export function lenderId({ domain, company, state } = {}) {
  const d = rootDomainOf(domain);
  if (d) return d;
  const s = slug(normCompany(company) || company);
  if (!s) return null;
  return state ? `${s}-${String(state).toLowerCase()}` : s;
}

const HONORIFIC = /^(dr|mr|mrs|ms|miss|prof)\.?\s+/i;
const SUFFIX = /,?\s+(jr|sr|ii|iii|iv|esq|cpa|mba|phd|md|cfa|cmb)\.?$/i;

/** Person name for comparisons: "Dr. José  O'Neil, Jr." -> "jose oneil". */
export function normName(name) {
  let s = String(name || '').trim().replace(HONORIFIC, '');
  for (let i = 0; i < 3; i++) s = s.replace(SUFFIX, '');
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/\b[a-z]\.\s*/g, ' ') // middle initials "J."
    .replace(/['’.]/g, '').replace(/[^a-z\s-]/g, ' ').replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
}

/** First + last token match (ignores middle names). */
export function sameName(a, b) {
  const x = normName(a).split(' ').filter(Boolean);
  const y = normName(b).split(' ').filter(Boolean);
  if (!x.length || !y.length) return false;
  if (x.join(' ') === y.join(' ')) return true;
  return x.length >= 2 && y.length >= 2 && x[0] === y[0] && x[x.length - 1] === y[y.length - 1];
}

export function splitFullName(full) {
  const parts = String(full || '').trim().replace(HONORIFIC, '').replace(SUFFIX, '').split(/\s+/)
    .filter((p) => p && !/^[A-Z]\.?$/.test(p));
  return { firstName: parts[0] || null, lastName: parts.length > 1 ? parts[parts.length - 1] : null };
}

export const LEADERSHIP_TITLE = /\b(owner|co-?owner|founder|co-?founder|founding (member|partner)|ceo|chief executive|president|managing (member|partner|director|principal)|principal|general partner)\b/i;
export const isLeadershipTitle = (t) => Boolean(t && LEADERSHIP_TITLE.test(t) && !/\b(vice|vp|svp|evp|assistant|associate|executive assistant to)\b/i.test(t));

// ---------- provenance ----------

/** A provenance entry { source, url[, detail] }. */
export function prov(source, url, detail) {
  const p = { source: String(source || 'unknown'), url: url || null };
  if (detail) p.detail = detail;
  return p;
}

const provKey = (p) => `${p?.source || ''}|${p?.url || ''}`;

/** Union of provenance lists (dedupe on source+url, first entry wins). */
export function unionSources(...lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) for (const p of list || []) {
    if (!p) continue;
    const k = provKey(p);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ ...p });
  }
  return out;
}

export function addSource(list, p) {
  return unionSources(list, [p]);
}

// Source names that are the same underlying origin (e.g. any page of the lender's own website).
const SOURCE_FAMILY = [
  [/^(website|site|own_site|homepage|about|team|contact|jsonld|schema)/i, 'website'],
  [/^(sunbiz|state_register|opencorporates|sos|secretary)/i, 'register'],
  [/^(sec|form_?d|edgar)/i, 'sec'],
  [/^(linkedin|ddgs|search|serper|brave|bing|yahoo|duckduckgo)/i, 'search'],
  [/^grok/i, 'grok'],
];

export function sourceFamily(p) {
  const s = String(p?.source || '');
  for (const [re, fam] of SOURCE_FAMILY) if (re.test(s)) return fam;
  return s.toLowerCase() || 'unknown';
}

/** Number of independent origins in a provenance list (all website pages count once). */
export function countIndependent(sources) {
  return new Set((sources || []).map(sourceFamily)).size;
}

// ---------- merge ----------

/** True for null/''/[]/objects whose every value is empty; 'unknown' counts as empty. */
export function isEmpty(v) {
  if (v == null || v === '' || v === 'unknown') return true;
  if (Array.isArray(v)) return v.length === 0;
  if (isPlainObject(v)) return Object.values(v).every(isEmpty);
  return false;
}

const EMAIL_RANK = { verified: 5, risky: 3, catch_all: 3, unknown: 2, guess: 1, invalid: 0 };

// "Confirmation strength" of an object value; higher wins, equal -> keep a.
function strength(v) {
  if (!isPlainObject(v)) return null;
  if (typeof v.confirmed === 'boolean') return v.confirmed ? 2 : 1;
  if (v.confidence === 'confirmed') return 2;
  if (v.confidence === 'likely') return 1;
  if (typeof v.status === 'string' && v.status in EMAIL_RANK) return EMAIL_RANK[v.status];
  if (typeof v.confidence === 'number') return v.confidence;
  return null;
}

function itemKey(path, item) {
  if (!isPlainObject(item)) return JSON.stringify(item);
  if (path.endsWith('people') || path === 'decisionMaker') return 'n:' + normName(item.name);
  if ('e164' in item && item.e164) return 'p:' + item.e164;
  if ('value' in item && item.value) return 'v:' + String(item.value).toLowerCase();
  if ('source' in item || 'url' in item) return provKey(item);
  return JSON.stringify(item);
}

function mergeArrays(path, a, b) {
  const out = a.map(clone);
  const idx = new Map(out.map((x, i) => [itemKey(path, x), i]));
  for (const item of b) {
    const k = itemKey(path, item);
    if (!idx.has(k)) { idx.set(k, out.length); out.push(clone(item)); continue; }
    const i = idx.get(k);
    if (isPlainObject(out[i]) && isPlainObject(item)) out[i] = mergeValue(path + '[]', out[i], item);
  }
  return out;
}

function mergeValue(path, a, b) {
  if (isEmpty(b)) return clone(a);
  if (isEmpty(a)) return clone(b);
  if (Array.isArray(a) && Array.isArray(b)) {
    if (path === 'notes') return [...new Set([...a, ...b])];
    if (path === 'discoveredFrom' || path.endsWith('sources')) return unionSources(a, b);
    return mergeArrays(path, a, b);
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    // Person-like values: same person -> combine sources; different -> keep the confirmed/stronger one.
    if ('name' in a && 'name' in b && a.name && b.name) {
      if (!sameName(a.name, b.name)) return clone((strength(b) ?? 0) > (strength(a) ?? 0) ? b : a);
      const merged = mergeObject(path, a, b);
      if (typeof a.confirmed === 'boolean' || typeof b.confirmed === 'boolean') merged.confirmed = Boolean(a.confirmed || b.confirmed);
      return merged;
    }
    const sa = strength(a); const sb = strength(b);
    if (sa != null && sb != null && sa !== sb) {
      // Values that are the "same thing" (same url/value) just merge; different -> stronger one wins.
      const same = (a.url && a.url === b.url) || (a.value && String(a.value).toLowerCase() === String(b.value).toLowerCase());
      if (!same) return clone(sb > sa ? b : a);
      const merged = mergeObject(path, sb > sa ? b : a, sb > sa ? a : b);
      return merged;
    }
    if (sa != null && sb != null && sa === sb && (a.url || a.value) && (b.url || b.value)
      && (a.url !== b.url || a.value !== b.value)) return clone(a);
    return mergeObject(path, a, b);
  }
  return clone(a); // both scalars non-empty: first wins
}

function mergeObject(path, a, b) {
  const out = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const p = path ? `${path}.${k}` : k;
    if (path === 'stages') out[k] = [a[k], b[k]].filter(Boolean).sort().pop() || null;
    else out[k] = mergeValue(p, a[k], b[k]);
  }
  return out;
}

/**
 * Merge two records of the same lender (a wins ties). Unions discoveredFrom/notes/people/contacts,
 * keeps non-empty values, and never replaces a confirmed value with an unconfirmed one.
 */
export function mergeLenders(a, b) {
  if (!a) return clone(b);
  if (!b) return clone(a);
  const out = mergeObject('', a, b);
  out.id = a.id || b.id;
  // blocked: any block reason sticks.
  out.blocked = a.blocked || b.blocked || null;
  return out;
}

/** Convenience: a lender's decision maker counts as confirmed only with 2 independent sources. */
export function dmConfirmed(dm) {
  return Boolean(dm && isLeadershipTitle(dm.title) && countIndependent(dm.sources) >= 2);
}
