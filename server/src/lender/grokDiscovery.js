// Grok bot DISCOVERY jobs: the same Grok Pro routine and webhook protocol as the lender checks in grok.js
// (POST GROK_BOT_WEBHOOK_URL with Bearer GROK_BOT_KEY; the bot POSTs { runId, summary, items } back to
// /api/lender/grok-report with a one-time token), but the task is to FIND lenders instead of checking known ones:
//   a) X scan: lenders posting "just funded", "now lending in <state>", "DSCR / fix and flip loans" in the last N days
//   b) open web: "hard money lender <city>", "private lender <state>" for thin states and cities.
// Every item is a candidate lender with dated evidence. On receipt:
//   known lender (same domain, phone, or normalized name + state) -> the evidence is added to its stored lead
//     (lender.grokActivity + research-trail events), nothing else changes;
//   new lender -> saved as a pending candidate; the next lender run of the workspace for that state picks it up
//     (pipeline `candidates`) and researches it like any other discovered lender.
// Persistence is the Lead Finder DB (the run folder is not kept across redeploys): a discovery run is an app_jobs
// row (type 'grok_discovery', token stored only as a hash), its candidates are app_search_leads rows (jobId = run).
// No new tables. Grok is one independent source; nothing it says replaces a confirmed value.
import crypto from 'node:crypto';
import { GLOBAL_RULES, grokSettings, grokMode, reportUrl, grokPrompt, sendGrokJob, parseGrokReport } from './grok.js';
import { newLender, lenderId, rootDomainOf, normCompany } from './schema.js';
import { stateFrom } from './sources/states.js';
import { normalizePhone, NON_OWNED_HOSTS } from '../extract.js';
import { bigLenderMatch, bankOrCreditUnionByName, nonLenderByName, applyBlocklist } from './blocklist.js';
import { trace, TOOLS } from './trace.js';
import { mergeGrokActivity } from './grokActivity.js';
import { knownMatch } from './known.js';
import { assertNotLocalSafe } from '../localSafe.js';

export const DISCOVERY_TYPE = 'grok_discovery';
export const DISCOVERY_BOT_NAME = 'Lender finder';
export const DISCOVERY_LAYER = 'Grok bot discovery (X / web)';
export const MAX_DISCOVERY_ITEMS = 200;
export const DEFAULT_SINCE_DAYS = 7;
export const MAX_KNOWN_DOMAINS = 150;
export const MAX_EVIDENCE = 5;
// States the directories cover poorly (plan §8.5): Mississippi, West Virginia, Delaware and the Mountain states.
export const THIN_STATES = ['MS', 'WV', 'DE', 'MT', 'ID', 'WY', 'UT', 'CO', 'NV', 'AZ', 'NM'];

export const DISCOVERY_RULES = [
  'Report lenders, not borrowers, agents or wholesalers: small and mid-size private / hard-money / DSCR / bridge / fix-and-flip lenders that fund loans. Skip banks, credit unions, big national lenders, marketplaces and directories.',
  'Every evidence item needs its date (YYYY-MM-DD), the exact post or page URL, and the text copied from it. Never invent a date, amount, city or deal.',
  'Only evidence from inside the time window. Older posts may still prove the lender exists: put that page in sourceUrl, not in evidence.',
  'Do not open or report linkedin.com pages.',
];

export const DISCOVERY_ITEM_FIELDS = {
  company: 'company name as the lender writes it',
  website: "the lender's own website (not X, Facebook, LinkedIn or a directory)",
  hqCity: 'HQ city if shown',
  hqState: 'HQ state, 2 letters',
  phone: 'business phone ONLY if printed on a public page',
  phoneSourceUrl: 'that page',
  lendsIn: 'states they say they lend in, 2 letters each',
  loanTypes: 'e.g. ["fix and flip","DSCR","bridge","construction"]',
  evidence: 'up to 5 dated posts/pages from the window: [{"date":"YYYY-MM-DD","text":"Just funded $450k fix & flip in Tampa","url":"https://x.com/.../status/..."}]',
  xUrl: 'company X profile',
  sourceUrl: 'the page where you found the lender',
  known: 'true if the website is in our known list',
  notes: 'one sentence if important (broker not lender, closed, ...)',
};

export const DISCOVERY_ITEM_TEMPLATE = {
  company: null, website: null, hqCity: null, hqState: null, phone: null, phoneSourceUrl: null, lendsIn: [], loanTypes: [],
  evidence: [{ date: null, text: null, url: null }], xUrl: null, sourceUrl: null, known: false, notes: null,
};

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g;
const clean = (v, n) => (v == null || typeof v === 'object' ? null : String(v).replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, n) || null);
const DAY = 86400000;
const isoDay = (d) => new Date(d).toISOString().slice(0, 10);

// ---------- input ----------

/** Validate a discovery request ({ states, cities, queries, sinceDays, mode }). Returns { error } or { value }. */
export function discoveryInput(body = {}) {
  const rawStates = (Array.isArray(body.states) ? body.states : String(body.states || '').split(/[,\s]+/)).map((x) => clean(x, 30)).filter(Boolean);
  const states = [];
  for (const s of rawStates) {
    const st = stateFrom(s);
    if (!st) return { error: `Unknown state "${String(s).slice(0, 30)}". Use 2-letter codes like MS, WV.` };
    if (!states.includes(st.abbr)) states.push(st.abbr);
  }
  // Cities: "Boise, ID; Tampa, FL" or an array. Each one "City, ST".
  const cities = (Array.isArray(body.cities) ? body.cities : String(body.cities || '').split(/[;\n|]/)).map((x) => clean(x, 60)).filter(Boolean);
  if (cities.some((c) => !/^[A-Za-z][A-Za-z .'-]*(,\s*[A-Za-z]{2})?$/.test(c))) return { error: 'Cities look like "Boise, ID" (letters only), separated by ";".' };
  const queries = (Array.isArray(body.queries) ? body.queries : String(body.queries || '').split(/[;\n]/)).map((x) => clean(x, 120)).filter(Boolean);
  if (!states.length && !cities.length && !queries.length) return { error: 'Pick at least one state or city.' };
  if (states.length > 15) return { error: 'Up to 15 states per discovery run.' };
  if (cities.length > 20) return { error: 'Up to 20 cities per discovery run.' };
  if (queries.length > 10) return { error: 'Up to 10 extra searches per discovery run.' };
  const n = Math.floor(Number(body.sinceDays));
  const sinceDays = Number.isFinite(n) && n >= 1 ? Math.min(90, n) : DEFAULT_SINCE_DAYS;
  const mode = ['auto', 'manual', 'webhook'].includes(body.mode) ? body.mode : 'auto';
  return { value: { states, cities, queries, sinceDays, mode } };
}

// ---------- job ----------

export function discoveryTaskText({ states = [], cities = [], queries = [], sinceDays = DEFAULT_SINCE_DAYS, knownDomains = [], now = new Date() } = {}) {
  const since = isoDay(new Date(now).getTime() - sinceDays * DAY);
  const where = states.length ? states.join(', ') : 'the cities below';
  const lines = [
    `Find small US private / hard-money / DSCR / fix-and-flip / bridge lenders, and their fresh lending activity, from public pages and X. Time window: the last ${sinceDays} days (since ${since}).`,
    `1. X: search posts from the window like "just funded", "funded", "closed", "now lending in <state>", "DSCR loans", "fix and flip loans", "hard money" for ${where}. For each lender posting, open its profile and website for name, website and HQ.`,
  ];
  if (states.length) lines.push(`2. Open web: search "hard money lender <state>", "private money lender <state>", "DSCR lender <state>", "fix and flip lender <state>" for: ${states.join(', ')}. Prefer lenders based in, or actively lending in, these states.`);
  if (cities.length) lines.push(`${states.length ? '3' : '2'}. Cities: search "hard money lender <city>", "private lender <city>" for: ${cities.join('; ')}.`);
  if (queries.length) lines.push(`Also search: ${queries.map((q) => `"${q}"`).join(', ')}.`);
  lines.push(
    'One item per lender (no duplicates). Up to 5 evidence items each, newest first. Leave out lenders you cannot tie to a source page.',
    '',
    knownDomains.length
      ? `Lenders we already know (report them ONLY when they posted new activity in the window, with "known": true): ${knownDomains.join(', ')}`
      : 'We know no lenders in these places yet.',
    '',
    'Item (JSON; null or [] when not found):',
    JSON.stringify(DISCOVERY_ITEM_TEMPLATE),
    '',
    'Summary: searches done, lenders found (new / known), anything you could not do.',
  );
  return lines.join('\n');
}

/** A discovery job in the admin's bot job shape (same envelope as buildGrokJob). */
export function buildGrokDiscoveryJob({ states = [], cities = [], queries = [], sinceDays = DEFAULT_SINCE_DAYS, knownDomains = [], runId = crypto.randomUUID(), reportTo = null, token = null, now = new Date() } = {}) {
  if (!states.length && !cities.length && !queries.length) throw new Error('no states, cities or searches for the Grok discovery job');
  const known = [...new Set((knownDomains || []).map((d) => rootDomainOf(d)).filter(Boolean))].slice(0, MAX_KNOWN_DOMAINS);
  return {
    runId,
    test: false,
    bot: DISCOVERY_BOT_NAME,
    kind: 'discovery',
    task: discoveryTaskText({ states, cities, queries, sinceDays, knownDomains: known, now }),
    rules: [...GLOBAL_RULES, ...DISCOVERY_RULES],
    settings: { kind: 'discovery', states, cities, queries, sinceDays, since: isoDay(new Date(now).getTime() - sinceDays * DAY), knownDomains: known, itemFields: DISCOVERY_ITEM_FIELDS },
    reportTo,
    reportHeader: token ? `Authorization: Bearer ${token}` : null,
  };
}

// ---------- validating items ----------

const httpUrl = (u) => {
  if (typeof u !== 'string' || u.length > 600) return null;
  try {
    const x = new URL(u.trim());
    if (!/^https?:$/.test(x.protocol) || x.username || x.password || !x.hostname.includes('.')) return null;
    return x.toString();
  } catch { return null; }
};
const host = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
const X_HOST = /(^|\.)(x|twitter)\.com$/i;
const LI_HOST = /(^|\.)linkedin\.com$/i;
// Directories and marketplaces are where lenders are listed, not their own sites.
const NOT_OWN_SITE = /(^|\.)(biggerpockets\.com|privatelenderlink\.com|flipperforce\.com|aaplonline\.com|sfranalytics\.com|hardmoneyhome\.com|lendingtree\.com|nerdwallet\.com|zillow\.com|yelp\.com|bbb\.org|youtube\.com|tiktok\.com|reddit\.com|medium\.com|substack\.com|x\.com|twitter\.com)$/i;

/** Company X profile -> https://x.com/<handle>, else null. */
export function xProfileUrl(u) {
  const x = httpUrl(u);
  if (!x || !X_HOST.test(host(x))) return null;
  const handle = new URL(x).pathname.split('/').filter(Boolean)[0];
  if (!handle || !/^[A-Za-z0-9_]{1,15}$/.test(handle) || /^(i|home|search|intent|share|hashtag|explore|settings)$/i.test(handle)) return null;
  return `https://x.com/${handle}`;
}

/**
 * One bot item -> { candidate } or { rejected: reason }. Never trusts the item: unknown keys are ignored, every
 * string is cleaned and clipped, every URL must be http(s), every fact needs a page, evidence must be dated
 * inside the window. Trail events (stage 'discover' / 'grok_activity') are put on candidate.trace.
 */
export function validateDiscoveryItem(item, { sinceDays = DEFAULT_SINCE_DAYS, runId = null, now = new Date(), runStates = [] } = {}) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return { rejected: 'not an object' };
  const company = clean(item.company, 160);
  if (!company || company.length < 2 || company.length > 120) return { rejected: 'no company name' };
  if (!/[a-z]/i.test(company) || /https?:|www\.|@|[<>{}]/i.test(company)) return { rejected: `company name looks wrong: ${company.slice(0, 60)}` };
  const dropped = [];

  // Evidence: dated, inside the window (+1 day of slack for time zones), with the page.
  const t = new Date(now).getTime();
  const from = t - (sinceDays + 1) * DAY;
  const evidence = [];
  for (const e of (Array.isArray(item.evidence) ? item.evidence : []).slice(0, 20)) {
    if (!e || typeof e !== 'object') continue;
    const url = httpUrl(e.url);
    const text = clean(e.text, 280);
    const raw = clean(e.date, 40);
    const d = raw && /^\d{4}-\d{2}-\d{2}/.test(raw) ? new Date(raw.slice(0, 10) + 'T00:00:00Z') : null;
    if (!url) { dropped.push('evidence without a URL'); continue; }
    if (LI_HOST.test(host(url))) { dropped.push('evidence on linkedin.com'); continue; }
    if (!text) { dropped.push(`evidence without text (${url})`); continue; }
    if (!d || Number.isNaN(d.getTime())) { dropped.push(`evidence without a date (${url})`); continue; }
    if (d.getTime() > t + DAY) { dropped.push(`evidence dated in the future (${raw})`); continue; }
    if (d.getTime() < from) { dropped.push(`evidence older than ${sinceDays} days (${raw})`); continue; }
    if (evidence.some((x) => x.url === url && x.date === isoDay(d))) continue;
    evidence.push({ date: isoDay(d), text, url });
  }
  evidence.sort((a, b) => b.date.localeCompare(a.date));
  evidence.splice(MAX_EVIDENCE);

  let sourceUrl = httpUrl(item.sourceUrl);
  if (sourceUrl && LI_HOST.test(host(sourceUrl))) { dropped.push('source page on linkedin.com'); sourceUrl = null; }
  sourceUrl = sourceUrl || evidence[0]?.url || null;
  if (!sourceUrl) return { rejected: 'no source page' };

  // Website: the lender's own site only.
  let xUrl = xProfileUrl(item.xUrl);
  let website = null; let domain = null;
  const w = httpUrl(item.website);
  if (item.website && !w) dropped.push('website is not a web address');
  if (w) {
    const h = host(w);
    if (X_HOST.test(h)) { xUrl = xUrl || xProfileUrl(w); dropped.push(`website ${w} is an X profile`); } else if (NON_OWNED_HOSTS.test(h) || NOT_OWN_SITE.test(h)) dropped.push(`website ${w} is not their own site`);
    else { domain = rootDomainOf(w); website = `https://${h}/`; }
  }
  if (item.xUrl && !xUrl) dropped.push('X profile URL not usable');

  // Blocklist by name / domain: not stored at all.
  const big = bigLenderMatch(company, domain);
  if (big) return { rejected: `${big.reason === 'not_lender' ? 'marketplace / directory' : 'big / national lender'} (${big.names?.[0] || company})` };
  const bc = bankOrCreditUnionByName(company);
  if (bc) return { rejected: bc === 'bank' ? 'bank' : 'credit union' };
  const nl = nonLenderByName(company);
  if (nl) return { rejected: nl };

  const hqState = stateFrom(clean(item.hqState, 30))?.abbr || null;
  const city = clean(item.hqCity, 60);
  const hqCity = city && /^[A-Za-z][A-Za-z .'-]*$/.test(city) ? city : null;
  const lendsIn = [...new Set((Array.isArray(item.lendsIn) ? item.lendsIn : []).slice(0, 60).map((s) => stateFrom(clean(s, 30))?.abbr).filter(Boolean))];
  const loanTypes = [...new Set((Array.isArray(item.loanTypes) ? item.loanTypes : []).slice(0, 12).map((s) => clean(s, 40)?.toLowerCase()).filter((s) => s && /^[a-z0-9 &/+-]+$/.test(s)))].slice(0, 8);

  let phone = null;
  const pText = clean(item.phone, 40);
  const pUrl = httpUrl(item.phoneSourceUrl);
  if (pText) {
    const p = normalizePhone(pText.replace(/\s*(?:x|ext\.?)\s*\d+$/i, ''), 'US');
    if (!p) dropped.push(`phone ${pText} is not a valid US number`);
    else if (!pUrl || LI_HOST.test(host(pUrl))) dropped.push(`phone ${pText} given without a source page`);
    else phone = { value: pText, e164: p.e164, type: p.type || null, url: pUrl };
  }

  const candidate = {
    key: lenderId({ domain, company, state: hqState }),
    company, domain, website, hqCity, hqState, phone, lendsIn, loanTypes, evidence, xUrl, sourceUrl,
    knownClaim: item.known === true, notes: clean(item.notes, 300), dropped: dropped.slice(0, 10),
    runId, runStates: runStates.slice(0, 15), foundAt: new Date(now).toISOString(), trace: [],
  };
  traceCandidate(candidate);
  return { candidate };
}

/** Research-trail events for a candidate (they move onto the lender record when a run picks it up). */
function traceCandidate(c) {
  const T = (field, result, detail, url) => trace(c, { stage: 'discover', field, layer: DISCOVERY_LAYER, tool: TOOLS.grok, result, detail, url });
  if (c.website) T('website', 'found', c.website, c.sourceUrl);
  else T('website', 'none', 'Grok gave no own website for this lender', c.sourceUrl);
  for (const d of c.dropped) if (/website|X profile/.test(d)) T(/X profile URL/.test(d) ? 'socials' : 'website', 'rejected', d, null);
  if (c.hqCity || c.hqState) T('hq', 'found', [c.hqCity, c.hqState].filter(Boolean).join(', '), c.sourceUrl);
  if (c.phone) T('business_phone', 'found', `${c.phone.value} (published, not yet checked by us)`, c.phone.url);
  for (const d of c.dropped) if (d.startsWith('phone')) T('business_phone', 'rejected', d, null);
  if (c.xUrl) T('socials', 'found', `X: ${c.xUrl}`, c.xUrl);
  if (c.notes) T('type', 'none', `Grok note: ${c.notes}`, c.sourceUrl);
  for (const d of c.dropped) if (d.startsWith('evidence')) T('activity', 'rejected', d, null);
  // The accepted evidence itself is traced from grokActivity (mergeGrokActivity) once it is on a lender.
}

/** Merge items about the same lender inside one report (same key, domain or phone). */
export function dedupeCandidates(list) {
  const out = [];
  for (const c of list) {
    const hit = out.find((o) => o.key === c.key || (c.domain && o.domain === c.domain) || (c.phone && o.phone?.e164 === c.phone.e164));
    if (!hit) { out.push(c); continue; }
    for (const e of c.evidence) if (!hit.evidence.some((x) => x.url === e.url && x.date === e.date)) hit.evidence.push(e);
    hit.evidence.sort((a, b) => b.date.localeCompare(a.date)).splice(MAX_EVIDENCE);
    for (const k of ['website', 'domain', 'hqCity', 'hqState', 'phone', 'xUrl', 'notes']) if (!hit[k] && c[k]) hit[k] = c[k];
    hit.lendsIn = [...new Set([...hit.lendsIn, ...c.lendsIn])];
    hit.loanTypes = [...new Set([...hit.loanTypes, ...c.loanTypes])].slice(0, 8);
  }
  return out;
}

// ---------- matching ----------

const phoneE164 = (v) => (v ? normalizePhone(String(v), 'US')?.e164 || null : null);
const nameKey = (s) => normCompany(s).replace(/^the /, '');
const stateOf = (k) => k.state || k.hqState || null;

// Lookup maps for one list of known rows (built once per list: phone parsing is slow).
const indexes = new WeakMap();
function knownIndex(rows) {
  let ix = indexes.get(rows);
  if (ix) return ix;
  ix = { domain: new Map(), phone: new Map(), name: new Map() };
  const add = (m, k, r) => { if (k && !m.has(k)) m.set(k, r); };
  for (const r of rows) {
    for (const d of [r.domain, r.website, /\./.test(r.id || '') ? r.id : null]) add(ix.domain, d ? rootDomainOf(d) : null, r);
    for (const p of [r.phone, r.owner_phone]) add(ix.phone, typeof p === 'string' ? phoneE164(p) : p?.e164, r);
    const n = nameKey(r.company);
    if (n) { if (!ix.name.has(n)) ix.name.set(n, []); ix.name.get(n).push(r); }
  }
  indexes.set(rows, ix);
  return ix;
}

/**
 * Find the known lender (lender_leads row or earlier candidate) a candidate is about:
 * domain first, then phone, then normalized name + same state. A name match with a state missing on one side only
 * counts when exactly one known lender has that name and the name has 2+ words. Returns { row, by } or null.
 */
export function matchKnown(c, rows = []) {
  const ix = knownIndex(rows);
  if (c.domain && ix.domain.has(c.domain)) return { row: ix.domain.get(c.domain), by: 'domain' };
  if (c.phone?.e164 && ix.phone.has(c.phone.e164)) return { row: ix.phone.get(c.phone.e164), by: 'phone' };
  const n = nameKey(c.company);
  const same = (n && ix.name.get(n)) || [];
  if (c.hqState) {
    const r = same.find((k) => stateOf(k) === c.hqState);
    if (r) return { row: r, by: 'name + state' };
  }
  if (same.length === 1 && n.includes(' ') && (!c.hqState || !stateOf(same[0]))) return { row: same[0], by: 'name' };
  return null;
}

/** Candidate -> a lender record for the pipeline (discover stage), with its trail and evidence. */
export function candidateToLender(c, now = new Date().toISOString()) {
  const l = newLender({
    id: c.key || lenderId({ domain: c.domain, company: c.company, state: c.hqState }),
    company: c.company,
    domain: c.domain || null,
    website: c.website || null,
    hq: { city: c.hqCity || null, state: c.hqState || null, address: null },
    discoveredFrom: [{ source: 'grok_discovery', url: c.sourceUrl, detail: `Grok bot${c.evidence?.[0] ? `: ${c.evidence[0].date} "${String(c.evidence[0].text).slice(0, 120)}"` : ''}` }],
    lendsIn: c.lendsIn?.length ? c.lendsIn : undefined,
    contacts: { business: { emails: [], phones: c.phone ? [{ value: c.phone.value, e164: c.phone.e164, type: c.phone.type || null, source: 'grok_published', url: c.phone.url }] : [], whatsapp: [] }, owner: { email: null, phone: null } },
    socials: c.xUrl ? { instagram: null, facebook: null, x: c.xUrl, youtube: null, tiktok: null } : undefined,
    stages: { discover: now },
  });
  l.discovery = { aliases: [], regionState: c.hqState || c.runStates?.[0] || null, sourceProfiles: [], descriptions: [], websiteFrom: c.website ? 'grok discovery' : null, grok: { runId: c.runId, loanTypes: c.loanTypes || [], notes: c.notes || null } };
  l.trace = (c.trace || []).map((e) => ({ ...e }));
  mergeGrokActivity(l, (c.evidence || []).map((e) => ({ ...e, runId: c.runId, foundAt: c.foundAt })));
  applyBlocklist(l, { traceStage: 'discover' });
  return l;
}

// ---------- persistence (Lead Finder DB through db.js: app_jobs + app_search_leads) ----------

async function dbApi() {
  const db = await import('../db.js');
  return { col: db.col, leadsRepo: db.leadsRepo };
}

const runOut = (j, { withPrompt = false } = {}) => j && ({
  id: j.id, status: j.status, mode: j.options?.mode || null, states: j.options?.states || [], cities: j.options?.cities || [],
  queries: j.options?.queries || [], sinceDays: j.options?.sinceDays ?? null, fromJobId: j.options?.fromJobId || null,
  createdBy: j.createdBy || null, createdAt: j.createdAt, finishedAt: j.finishedAt || null, stats: j.stats || null, error: j.error || null,
  ...(withPrompt ? { prompt: j.options?.prompt || null } : {}),
});
export { runOut as discoveryRunOut };

/** The discovery run with this id (any workspace when workspaceUuid is null), or null. Never throws. */
export async function findDiscoveryRun(runId, workspaceUuid = null) {
  if (!/^[0-9a-f-]{36}$/i.test(String(runId || ''))) return null;
  try {
    const { col } = await dbApi();
    return await col('jobs').findOne({ id: String(runId), type: DISCOVERY_TYPE, ...(workspaceUuid ? { workspaceUuid } : {}) });
  } catch { return null; }
}

export async function listDiscoveryRuns(workspaceUuid, limit = 50) {
  const { col } = await dbApi();
  return col('jobs').find({ workspaceUuid, type: DISCOVERY_TYPE }).sort({ createdAt: -1 }).limit(limit).toArray();
}

/** Candidate rows of a workspace (all discovery runs), newest runs first. */
export async function candidateRows(workspaceUuid, { runIds = null } = {}) {
  const { col } = await dbApi();
  const ids = runIds || (await listDiscoveryRuns(workspaceUuid, 200)).map((r) => r.id);
  if (!ids.length) return [];
  const out = [];
  for (let i = 0; i < ids.length; i += 100) out.push(...await col('leads').find({ workspaceUuid, jobId: { $in: ids.slice(i, i + 100) } }).sort({ seq: 1 }).toArray());
  return out;
}

const saveCandidate = async (col, row, data) => col('leads').updateOne({ workspaceUuid: row.workspaceUuid, seq: row.seq }, { $set: { data } });

/**
 * Pending candidates for a lender run: new lenders whose HQ or lending states (or, without either, the discovery
 * run's states) overlap the run's states. Returns [{ seq, lender }] (lender = pipeline record).
 */
export async function pendingCandidates(workspaceUuid, { states = [], limit = 100, excludeIds = null } = {}) {
  const want = new Set(states || []);
  const rows = (await candidateRows(workspaceUuid)).filter((r) => r.data?.status === 'new');
  const fits = (c) => !want.size || [c.hqState, ...(c.lendsIn || [])].some((s) => want.has(s)) || (!c.hqState && !(c.lendsIn || []).length && (c.runStates || []).some((s) => want.has(s)));
  const out = [];
  for (const r of rows) {
    const c = r.data;
    if (!fits(c)) continue;
    const lender = candidateToLender(c);
    if (excludeIds?.size && (excludeIds.has(c.key) || knownMatch(lender, excludeIds))) continue;
    out.push({ seq: r.seq, workspaceUuid, lender });
    if (out.length >= limit) break;
  }
  return out;
}

/** Mark candidates as taken by a lender run (they are researched there; the run's sync stores them as leads). */
export async function markCandidatesPicked(picked = [], jobId) {
  if (!picked.length) return 0;
  const { col } = await dbApi();
  const now = new Date().toISOString();
  let n = 0;
  for (const p of picked) {
    const row = await col('leads').findOne({ workspaceUuid: p.workspaceUuid, seq: p.seq });
    if (!row || row.data?.status !== 'new') continue;
    await saveCandidate(col, row, { ...row.data, status: 'picked', pickedBy: jobId, pickedAt: now });
    n += 1;
  }
  return n;
}

// ---------- start ----------

async function knownForStates(workspaceUuid, states, db) {
  if (!db?.configured) return [];
  try {
    const rows = await db.knownLenders(workspaceUuid);
    const want = new Set(states);
    return rows.filter((r) => r.domain && (!want.size || want.has(r.state))).map((r) => r.domain);
  } catch { return []; }
}

/**
 * Create a discovery run and send it (webhook) or keep it for pasting (manual). mode: 'auto' (webhook when the
 * routine and a public URL are configured, else manual) | 'manual' | 'webhook'. Returns the run (with its prompt).
 */
export async function startGrokDiscovery({ workspaceUuid, createdBy = null, input = {}, mode = 'auto', fromJobId = null, env = process.env, fetchImpl = fetch, leadDbImpl = null, log = () => {} } = {}) {
  assertNotLocalSafe('starting a Grok discovery run');
  const { error, value } = discoveryInput({ ...input, mode: input.mode || mode });
  if (error) throw Object.assign(new Error(error), { status: 400 });
  const { col } = await dbApi();
  const db = leadDbImpl || (await import('./leadDb.js')).leadDb({ env });
  const knownDomains = await knownForStates(workspaceUuid, value.states, db);
  const s = grokSettings(env);
  const ready = Boolean(s.webhookUrl && s.key && s.publicUrl);
  const useWebhook = value.mode !== 'manual' && ready && (value.mode === 'webhook' || grokMode(env) === 'webhook');
  if (value.mode === 'webhook' && !ready) log('grok discovery: webhook mode needs GROK_BOT_WEBHOOK_URL, GROK_BOT_KEY and LEADGEN_PUBLIC_URL; using manual mode');
  const runId = crypto.randomUUID();
  const token = useWebhook ? crypto.randomBytes(32).toString('hex') : null;
  const job = buildGrokDiscoveryJob({ ...value, knownDomains, runId, reportTo: useWebhook ? reportUrl(env) : null, token });
  const prompt = grokPrompt(job);
  const now = new Date().toISOString();
  const row = {
    id: runId, workspaceUuid, type: DISCOVERY_TYPE, createdBy,
    category: 'Grok discovery', location: [...value.states, ...value.cities].join(', ').slice(0, 200) || 'searches', target: null,
    options: { states: value.states, cities: value.cities, queries: value.queries, sinceDays: value.sinceDays, mode: useWebhook ? 'webhook' : 'manual', tokenHash: token ? sha(token) : null, knownDomains: knownDomains.length, fromJobId, prompt },
    runDir: null, status: useWebhook ? 'sent' : 'waiting_manual', stats: null, createdAt: now,
  };
  await col('jobs').insertOne(row); // saved before sending, so a fast answer finds its run
  if (useWebhook) {
    const r = await sendGrokJob(job, { webhookUrl: s.webhookUrl, key: s.key, fetchImpl });
    if (!r.ok) {
      row.status = 'failed'; row.error = r.error; row.finishedAt = new Date().toISOString();
      await col('jobs').updateOne({ id: runId }, { $set: { status: 'failed', error: r.error, finishedAt: row.finishedAt } });
      log(`grok discovery ${runId} not sent: ${r.error}`);
    } else log(`grok discovery ${runId} sent (${[...value.states, ...value.cities].join(', ')}; last ${value.sinceDays} days)`);
  } else log(`grok discovery ${runId}: manual mode, paste the job into Grok and import the answer`);
  return runOut(row, { withPrompt: true });
}

// ---------- receive ----------

/**
 * Turn a parsed report into candidates and activity (the run row must be the discovery run). Returns stats.
 * known lenders -> evidence added to the stored lead; earlier pending candidate -> evidence merged into it;
 * new -> a pending candidate row for this run.
 */
export async function processDiscoveryReport(run, report, { leadDbImpl = null, env = process.env, now = new Date(), log = () => {} } = {}) {
  const { col, leadsRepo } = await dbApi();
  const ws = run.workspaceUuid;
  const o = run.options || {};
  const items = (report.items || []).slice(0, MAX_DISCOVERY_ITEMS);
  const stats = { items: (report.items || []).length, accepted: 0, new: 0, known: 0, repeat: 0, evidenceAdded: 0, rejected: 0, rejectedList: [], summary: report.summary || null };
  const accepted = [];
  for (const item of items) {
    const v = validateDiscoveryItem(item, { sinceDays: o.sinceDays || DEFAULT_SINCE_DAYS, runId: run.id, now, runStates: o.states || [] });
    if (v.rejected) {
      stats.rejected += 1;
      if (stats.rejectedList.length < 50) stats.rejectedList.push({ company: clean(item?.company, 80), reason: v.rejected });
    } else accepted.push(v.candidate);
  }
  const list = dedupeCandidates(accepted);
  stats.accepted = list.length;

  const db = leadDbImpl || (await import('./leadDb.js')).leadDb({ env });
  let known = [];
  if (db.configured) {
    try { known = await db.knownLenders(ws); } catch (e) { stats.knownError = String(e.message).slice(0, 200); log(`grok discovery: could not read known lenders: ${e.message}`); }
  } else stats.knownError = 'Lead Finder DB not configured: known lenders not checked';
  const earlier = (await candidateRows(ws)).filter((r) => r.jobId !== run.id && ['new', 'picked'].includes(r.data?.status))
    .map((r) => ({ ...r.data, id: r.data.key, _row: r }));

  for (const c of list) {
    const entries = c.evidence.map((e) => ({ ...e, runId: run.id, foundAt: c.foundAt }));
    const k = matchKnown(c, known);
    if (k) {
      let added = 0;
      try { added = (await db.addGrokActivity(ws, k.row.id, entries.map((e) => ({ ...e, matchedBy: k.by })))).added; } catch (e) { log(`grok discovery: activity for ${k.row.id} not saved: ${e.message}`); }
      stats.known += 1; stats.evidenceAdded += added;
      await leadsRepo.insert(ws, run.id, { ...c, status: 'known', lenderId: k.row.id, matchedBy: k.by, evidenceAdded: added });
      continue;
    }
    const e = matchKnown(c, earlier);
    if (e) {
      const row = e.row._row;
      const data = { ...row.data };
      const before = (data.evidence || []).length;
      data.evidence = [...(data.evidence || [])];
      for (const x of c.evidence) if (!data.evidence.some((y) => y.url === x.url && y.date === x.date)) data.evidence.push(x);
      data.evidence.sort((a, b) => String(b.date).localeCompare(String(a.date))).splice(MAX_EVIDENCE);
      for (const f of ['website', 'domain', 'hqCity', 'hqState', 'phone', 'xUrl']) if (!data[f] && c[f]) data[f] = c[f];
      data.seenInRuns = [...new Set([...(data.seenInRuns || [data.runId]), run.id])];
      await saveCandidate(col, row, data);
      stats.repeat += 1; stats.evidenceAdded += data.evidence.length - before;
      await leadsRepo.insert(ws, run.id, { ...c, status: 'repeat', candidateSeq: row.seq, matchedBy: e.by });
      continue;
    }
    await leadsRepo.insert(ws, run.id, { ...c, status: 'new' });
    stats.new += 1; stats.evidenceAdded += c.evidence.length;
  }
  return stats;
}

const tokenOk = (run, bearer) => {
  const given = sha(bearer || '');
  const want = String(run?.options?.tokenHash || '');
  return want.length === given.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want));
};

async function finish(run, report, opts) {
  const { col } = await dbApi();
  const stats = await processDiscoveryReport(run, report, opts);
  const status = report.failed ? 'failed' : 'done';
  const set = { status, stats, finishedAt: new Date().toISOString(), ...(report.failed ? { error: (report.summary || 'The bot reported a failure').slice(0, 500) } : {}) };
  await col('jobs').updateOne({ id: run.id, workspaceUuid: run.workspaceUuid }, { $set: set });
  (opts?.log || (() => {}))(`grok discovery ${run.id}: ${stats.new} new lenders, ${stats.known} known (${stats.evidenceAdded} evidence), ${stats.repeat} repeats, ${stats.rejected} rejected`);
  return { ok: true, discovery: true, runId: run.id, status, ...Object.fromEntries(Object.entries(stats).filter(([k]) => k !== 'rejectedList' && k !== 'summary')) };
}

/** POST /api/lender/grok-report for a discovery run: one-time token, then the items. Throws errors with .status. */
export async function receiveGrokDiscoveryReport(body, bearer, opts = {}) {
  const p = parseGrokReport(body);
  if (p.error) throw Object.assign(new Error(p.error), { status: 400 });
  const run = await findDiscoveryRun(p.runId);
  if (!run || !run.options?.tokenHash || !tokenOk(run, bearer)) throw Object.assign(new Error('unknown run or wrong token'), { status: 401 });
  if (run.status === 'done') return { ok: true, already: true };
  return finish(run, p, opts);
}

/** Manual mode: a pasted answer for one discovery run of this workspace. */
export async function importGrokDiscoveryReport(workspaceUuid, runId, answer, opts = {}) {
  const run = await findDiscoveryRun(runId, workspaceUuid);
  if (!run) throw Object.assign(new Error('Discovery run not found'), { status: 404 });
  if (run.status === 'done') throw Object.assign(new Error('This discovery run already has its answer.'), { status: 409 });
  const p = parseGrokReport(answer, { requireRunId: false });
  if (p.error) throw Object.assign(new Error(p.error), { status: 400 });
  if (p.runId && p.runId !== run.id) throw Object.assign(new Error('This answer belongs to another Grok job (runId differs).'), { status: 400 });
  return finish(run, p, opts);
}
