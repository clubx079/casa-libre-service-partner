// Run files (state.json) + outputs: leads.csv (ranked, Aerophone-first columns), leads.json, report.md.
import { loanScale } from './loanScale.js';
import { researchCompleteness, ownerFamilies } from './research.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { slug } from './schema.js';
import { pitchGapsText } from './pitch.js';
import { evaluateRun, formatEvalMarkdown, loadGold } from './eval/run.js';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// ---------- run folders + state ----------

/** Folder that holds every run: <repo>/runs (override LENDER_RUNS_DIR). */
export const runsDir = () => process.env.LENDER_RUNS_DIR || path.resolve(serverRoot, '..', 'runs');

export function dayStamp(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export const safeRunName = (name) => slug(name).slice(0, 40) || 'run';

/** runs/<YYYY-MM-DD>-<name>; an existing folder path or folder name is returned as is. */
export function runDirFor(name, date = new Date()) {
  if (!name) throw new Error('run name required');
  if (path.isAbsolute(name) || name.includes('/') || name.includes('\\')) return path.resolve(name);
  const direct = path.join(runsDir(), name);
  if (/^\d{4}-\d{2}-\d{2}-/.test(name)) return direct;
  return path.join(runsDir(), `${dayStamp(date)}-${safeRunName(name)}`);
}

/** Find a run folder by full name, "<date>-<name>", or plain name (latest date wins). */
export function findRunDir(nameOrPath) {
  if (!nameOrPath) return null;
  const p = path.resolve(nameOrPath);
  if (fs.existsSync(path.join(p, 'state.json'))) return p;
  const root = runsDir();
  if (fs.existsSync(path.join(root, nameOrPath, 'state.json'))) return path.join(root, nameOrPath);
  if (!fs.existsSync(root)) return null;
  const want = safeRunName(nameOrPath);
  const hits = fs.readdirSync(root).filter((d) => d.replace(/^\d{4}-\d{2}-\d{2}-/, '') === want && fs.existsSync(path.join(root, d, 'state.json'))).sort();
  return hits.length ? path.join(root, hits[hits.length - 1]) : null;
}

export function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text);
  try { fs.renameSync(tmp, file); } catch { fs.writeFileSync(file, text); fs.rmSync(tmp, { force: true }); }
}

export const writeJson = (file, data) => writeFileAtomic(file, JSON.stringify(data, null, 2));

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
}

export const loadState = (runDir) => readJson(path.join(runDir, 'state.json'));

export function saveState(runDir, state) {
  state.updatedAt = new Date().toISOString();
  writeJson(path.join(runDir, 'state.json'), state);
}

// ---------- ranking ----------

const GRADE_ORDER = { A: 0, B: 1, C: 2 };

/** Non-blocked lenders sorted by grade (A, B, C, none), then points (high first). Sets lender.rank. */
export function rankLenders(lenders) {
  const list = (lenders || []).filter((l) => !l.blocked);
  list.sort((a, b) => ((GRADE_ORDER[a.score?.grade] ?? 3) - (GRADE_ORDER[b.score?.grade] ?? 3))
    || ((b.score?.points ?? -1e9) - (a.score?.points ?? -1e9))
    || String(a.company || a.id).localeCompare(String(b.company || b.id)));
  list.forEach((l, i) => { l.rank = i + 1; });
  for (const l of lenders || []) if (l.blocked) l.rank = null;
  return list;
}

// ---------- CSV ----------

const EMAIL_PREF = { verified: 0, unknown: 1, risky: 2, catch_all: 2 };

/** Best business email: never guess/invalid; verified first, then non-generic, then generic. */
export function bestBusinessEmail(l) {
  const emails = (l.contacts?.business?.emails || []).filter((e) => e?.value && !['guess', 'invalid'].includes(e.status));
  emails.sort((a, b) => ((EMAIL_PREF[a.status] ?? 3) - (EMAIL_PREF[b.status] ?? 3)) || (Number(Boolean(a.generic)) - Number(Boolean(b.generic))));
  return emails[0] || null;
}

// Local office lines first (site order kept within a type), toll-free last.
const PHONE_PREF = { landline: 0, landline_or_mobile: 0, mobile: 1, voip: 2, unknown: 2, toll_free: 3 };
export function bestBusinessPhone(l) {
  const phones = [...(l.contacts?.business?.phones || [])].filter((p) => p?.value || p?.e164);
  phones.sort((a, b) => (PHONE_PREF[a.type] ?? 2) - (PHONE_PREF[b.type] ?? 2));
  return phones[0] || null;
}

const phoneText = (p) => (p ? p.e164 || p.value : null);

/** Owner WhatsApp first, then the business numbers (old records hold plain strings). [{ value, e164, url }] */
export function whatsappNumbers(l) {
  const out = [];
  const add = (w, owner) => {
    const v = typeof w === 'string' ? { value: w, e164: w, url: null } : w;
    const key = v?.e164 || v?.value;
    if (key && !out.some((x) => (x.e164 || x.value) === key)) out.push({ ...v, owner });
  };
  add(l?.contacts?.owner?.whatsapp, true);
  for (const w of l?.contacts?.business?.whatsapp || []) add(w, false);
  return out;
}
const srcUrls = (list) => (list || []).map((s) => s?.url).filter(Boolean).join(' | ');
const yn = (v) => (v === true ? 'yes' : v === false ? 'no' : '');

const PUBLISHED_SOURCE = /^(published|grok_published)/;
/**
 * The owner's email only when it is REAL: published on a page we can link to, or a mailbox the mail server
 * confirmed (status verified). Pattern guesses and catch-all patterns (also in older runs) are never returned.
 */
export function realOwnerEmail(l) {
  const e = l?.contacts?.owner?.email;
  if (!e?.value || e.status === 'invalid') return null;
  if (e.status === 'verified') return e;
  if (PUBLISHED_SOURCE.test(e.source || '') && e.url) return e;
  return null;
}

/** The lender record with unconfirmed owner emails removed (what we store and show). */
export function withoutGuesses(l) {
  const owner = l?.contacts?.owner;
  if (!owner?.email || realOwnerEmail(l)) return l;
  return { ...l, contacts: { ...l.contacts, owner: { ...owner, email: null } } };
}

export function dialerFields(l) {
  const dm = l.decisionMaker;
  const ownerPhone = l.contacts?.owner?.phone?.confidence === 'likely' ? null : l.contacts?.owner?.phone;
  const ownerEmail = realOwnerEmail(l);
  const biz = bestBusinessEmail(l);
  return {
    firstName: dm?.firstName || (dm?.name ? dm.name.split(/\s+/)[0] : null),
    lastName: dm?.lastName || (dm?.name && dm.name.trim().includes(' ') ? dm.name.trim().split(/\s+/).pop() : null),
    phone: phoneText(ownerPhone) || phoneText(bestBusinessPhone(l)),
    phoneIsOwner: Boolean(phoneText(ownerPhone)),
    email: ownerEmail ? ownerEmail.value : biz?.value || null,
    emailIsOwner: Boolean(ownerEmail),
    company: l.company,
    title: dm?.title || null,
    // The rep's pitch (observed gaps only, see pitch.js).
    pitchOpener: l.pitch?.opener || null,
    pitchGaps: pitchGapsText(l.pitch),
  };
}

export const CSV_COLUMNS = [
  ['First Name', (l, d) => d.firstName],
  ['Last Name', (l, d) => d.lastName],
  ['Phone', (l, d) => d.phone],
  ['Email', (l, d) => d.email],
  ['Company', (l, d) => d.company],
  ['Title', (l, d) => d.title],
  ['Rank', (l) => l.rank],
  ['Grade', (l) => l.score?.grade],
  ['Points', (l) => l.score?.points],
  ['Why They Fit', (l) => l.score?.whyFit],
  ['pitch_opener', (l, d) => d.pitchOpener],
  ['pitch_gaps', (l, d) => d.pitchGaps],
  ['Phone Is Owner', (l, d) => yn(d.phoneIsOwner)],
  ['Email Is Owner', (l, d) => yn(d.emailIsOwner)],
  ['Website', (l) => l.website],
  ['Domain', (l) => l.domain],
  ['City', (l) => l.hq?.city],
  ['State', (l) => l.hq?.state],
  ['Address', (l) => l.hq?.address],
  ['HQ Source', (l) => l.hq?.source],
  ['Lends In', (l) => (l.lendsIn || []).join(' ')],
  ['Type', (l) => l.type],
  ['Type Confidence', (l) => l.typeEvidence?.confidence],
  ['Type Evidence URL', (l) => l.typeEvidence?.url],
  ['Products', (l) => (l.products || []).join('; ')],
  ['Activity', (l) => (l.activity ? `${l.activity.loans ?? '?'} loans ${l.activity.period || ''}`.trim() : null)],
  ['Activity Source', (l) => l.activity?.url || l.activity?.source],
  ['Last Recorded Loan', (l) => l.activity?.lastLoan],
  ['Loans Last 90 Days', (l) => l.activity?.last90],
  ['Days Since Last Loan', (l) => l.activity?.daysSinceLastLoan],
  ['Decision Maker', (l) => l.decisionMaker?.name],
  ['DM Confirmed', (l) => (l.decisionMaker ? yn(Boolean(l.decisionMaker.confirmed)) : '')],
  ['DM Sources', (l) => srcUrls(l.decisionMaker?.sources)],
  ['Research %', (l) => l.research?.score ?? researchCompleteness(l).score],
  ['Research Missing', (l) => (l.research?.missing || researchCompleteness(l).missing).join('; ')],
  ['Owner Sources', (l) => ownerFamilies(l).join('+')],
  ['Owner Email', (l) => realOwnerEmail(l)?.value],
  ['Owner Email Status', (l) => realOwnerEmail(l)?.status],
  ['Owner Email Source', (l) => { const e = realOwnerEmail(l); return e ? [e.source, e.url].filter(Boolean).join(' ') : null; }],
  ['Owner Email (published, unverified)', (l) => { const e = l.contacts?.owner?.email; return e && /^(published|grok_published)/.test(e.source || '') && e.status !== 'invalid' && e.status !== 'verified' ? e.value : null; }],
  ['Owner Phone', (l) => phoneText(l.contacts?.owner?.phone)],
  ['Owner Phone Confidence', (l) => l.contacts?.owner?.phone?.confidence],
  ['Owner Phone Source', (l) => l.contacts?.owner?.phone?.url || l.contacts?.owner?.phone?.source],
  ['Business Email', (l) => bestBusinessEmail(l)?.value],
  ['All Business Emails', (l) => (l.contacts?.business?.emails || []).map((e) => `${e.value} [${e.status || 'unknown'}]`).join('; ')],
  ['Business Phone', (l) => phoneText(bestBusinessPhone(l))],
  ['All Business Phones', (l) => (l.contacts?.business?.phones || []).map((p) => phoneText(p)).filter(Boolean).join('; ')],
  // WhatsApp: the owner's (tied to them on a cited page) first, then the company's; each seen on a page we can link.
  ['WhatsApp', (l) => whatsappNumbers(l).map((w) => w.e164 || w.value).join('; ')],
  ['Owner WhatsApp', (l) => { const w = l.contacts?.owner?.whatsapp; return w ? w.e164 || w.value : null; }],
  ['WhatsApp Source', (l) => [...new Set(whatsappNumbers(l).map((w) => w.url).filter(Boolean))].join(' | ')],
  ['Contact Sources', (l) => [...new Set([...(l.contacts?.business?.emails || []), ...(l.contacts?.business?.phones || [])].map((x) => x.url).filter(Boolean))].join(' | ')],
  ['Owner LinkedIn', (l) => l.linkedin?.owner?.url],
  ['Owner LinkedIn Confidence', (l) => l.linkedin?.owner?.confidence],
  ['Owner LinkedIn Source', (l) => l.linkedin?.owner?.source],
  ['Company LinkedIn', (l) => l.linkedin?.company?.url],
  ['Company LinkedIn Source', (l) => l.linkedin?.company?.source],
  ['Instagram', (l) => l.socials?.instagram],
  ['Facebook', (l) => l.socials?.facebook],
  ['X', (l) => l.socials?.x],
  ['YouTube', (l) => l.socials?.youtube],
  ['Owner X', (l) => l.ownerSocials?.x],
  ['Owner Instagram', (l) => l.ownerSocials?.instagram],
  ['TikTok', (l) => l.socials?.tiktok],
  ['Runs Google Ads', (l) => yn(l.signals?.googleAds?.running)],
  ['Live Google Ads 30d', (l) => { const g = l.signals?.googleAds; return g?.liveAds30d == null ? null : `${g.liveAds30dAtLeast ? '>=' : ''}${g.liveAds30d}`; }],
  ['Google Ads Evidence', (l) => l.signals?.googleAds?.evidence],
  ['Google Ads Source', (l) => l.signals?.googleAds?.url],
  ['Google Rating', (l) => l.signals?.gbp?.rating],
  ['Google Reviews', (l) => l.signals?.gbp?.reviews],
  ['Google Profile', (l) => l.signals?.gbp?.url],
  ['Traffic Tier', (l) => l.signals?.traffic?.tier],
  // Raw traffic evidence. No free source counts visits for small sites; the Common Crawl link rank ranks how well-linked the domain is.
  ['Tranco Rank', (l) => l.signals?.traffic?.trancoRank ?? (l.signals?.traffic ? 'not in top 1M' : null)],
  ['CC Link Rank', (l) => l.signals?.traffic?.ccRank ?? (l.signals?.traffic?.ccInGraph === false ? 'not linked' : null)],
  ['CC Percentile', (l) => l.signals?.traffic?.ccPercentile],
  ['Archive Days 3m', (l) => l.signals?.traffic?.waybackDays3m],
  ['Archive Months 12m', (l) => l.signals?.traffic?.waybackMonths12m],
  ['Grok Traffic 3m Avg', (l) => l.signals?.traffic?.grokEstimate?.monthlyVisits3mAvg],
  ['Grok Traffic Source', (l) => l.signals?.traffic?.grokEstimate?.url],
  ['Archive Days 12m', (l) => l.signals?.traffic?.waybackDays12m],
  ['Sitemap Pages', (l) => l.signals?.traffic?.sitemapUrls],
  ['Blog Posts', (l) => l.signals?.traffic?.blogPosts],
  ['Newest Blog Post', (l) => l.signals?.traffic?.latestBlogPost],
  ['Sitemap Last Updated', (l) => l.signals?.traffic?.sitemapLastmod],
  ['llms.txt', (l) => yn(l.signals?.site?.llmsTxt)],
  ['HTTPS', (l) => yn(l.signals?.site?.https)],
  ['Homepage Load Seconds', (l) => l.signals?.site?.loadSeconds],
  ['Domain Registered', (l) => l.signals?.traffic?.domainRegistered],
  ['Traffic Evidence', (l) => (typeof l.signals?.traffic?.evidence === 'string' ? l.signals.traffic.evidence : l.signals?.traffic?.evidence ? JSON.stringify(l.signals.traffic.evidence) : null)],
  ['Site Issues', (l) => (l.signals?.site?.issues || []).join('; ')],
  // Free traffic + marketing data (no paid APIs). crux_bucket: Chrome UX Report popularity bucket (1000 = top 1k ...
  // 50000000 = top 50M; 'not in CrUX' = below its public minimum). visit_band: an ESTIMATED monthly-visits range.
  // organic_*: free search engine results (not Google). meta_ads_running: the Grok bot's Meta Ad Library check.
  ['crux_bucket', (l) => { const t = l.signals?.traffic; return t?.cruxBucket ?? (t?.cruxChecked ? 'not in CrUX' : null); }],
  ['crux_source', (l) => l.signals?.traffic?.cruxSourceUrl],
  ['visit_band', (l) => (l.signals?.traffic?.visitBand ? `${l.signals.traffic.visitBand} (estimate)` : null)],
  ['visit_band_basis', (l) => { const t = l.signals?.traffic; return t?.visitBand ? `${t.visitBandConfidence} confidence: ${t.visitBandBasis}` : null; }],
  ['organic_best_rank', (l) => { const o = l.signals?.organic; return o?.checked ? o.bestRank ?? `not in top 10` : null; }],
  ['organic_ranking_queries', (l) => { const o = l.signals?.organic; return o?.checked ? `${o.rankingQueries} of ${o.moneyQueries}` : null; }],
  ['brand_first', (l) => yn(l.signals?.organic?.brandFirst)],
  ['organic_engine', (l) => (l.signals?.organic?.checked ? l.signals.organic.engine : null)],
  ['loan_volume_12m_usd', (l) => loanScale(l)?.totalUsd ?? null],
  ['avg_loan_usd', (l) => loanScale(l)?.avgUsd ?? null],
  ['loan_volume_scope', (l) => { const x = loanScale(l); return x ? `${x.loans} loans, ${x.scope || 'all'} (${x.source})` : null; }],
  ['meta_ads_running', (l) => yn(l.signals?.metaAds?.running)],
  ['meta_ads_source', (l) => l.signals?.metaAds?.url],
  ['meta_pixel', (l) => (l.signals?.tags && typeof l.signals.tags === 'object' ? yn(Boolean(l.signals.tags.metaPixel)) : null)],
  ['meta_ad_library_url', (l) => metaAdLibraryUrl(l.company)],
  ['google_ads_count', (l) => l.signals?.googleAds?.adActivity?.adsCount ?? (l.signals?.googleAds?.basis === 'transparency_center' ? l.signals.googleAds.adCount : null)],
  ['ad_pixels', (l) => (l.signals?.marketing ? (l.signals.marketing.adPixels || []).join('; ') : null)],
  ['marketing_verdict', (l) => l.signals?.marketing?.verdict],
  ['dfs_google_visits_month', (l) => l.signals?.dataforseo?.organicTraffic],
  ['dfs_keywords', (l) => l.signals?.dataforseo?.organicKeywords],
  ['dfs_traffic_value_usd', (l) => l.signals?.dataforseo?.trafficValueUsd],
  ['dfs_google_ads_keywords', (l) => l.signals?.dataforseo?.paidKeywords],
  ['dfs_top_keywords', (l) => (l.signals?.dataforseo?.topKeywords || []).map((k) => `${k.keyword} (#${k.rank ?? '?'})`).join('; ') || null],
  ['marketing_evidence', (l) => l.signals?.marketing?.evidence],
  ['Score Reasons', (l) => (l.score?.reasons || []).join('; ')],
  ['Grok Checked', (l) => l.grok?.checkedAt],
  ['Grok News', (l) => (l.grok?.findings?.news || []).map((n) => [n.date, n.headline, n.url].filter(Boolean).join(' ')).join(' | ')],
  ['Grok Sources', (l) => (l.grok?.sources || []).join(' | ')],
  ['Discovered From', (l) => (l.discoveredFrom || []).map((d) => [d.source, d.detail, d.url].filter(Boolean).join(' ')).join(' | ')],
  ['Notes', (l) => (l.notes || []).join(' | ')],
  ['Lender Id', (l) => l.id],
];

export function csvCell(v) {
  if (v == null) return '';
  const s = String(v);
  // Prefix formula-like values so spreadsheets don't execute them (phone numbers "+1..." are fine).
  const safe = /^[=+\-@]/.test(s) && !/^\+\d/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Ranked CSV of the non-blocked lenders. */
export function toLenderCsv(lenders) {
  const ranked = rankLenders(lenders);
  const rows = ranked.map((l) => { const d = dialerFields(l); return CSV_COLUMNS.map(([, f]) => csvCell(f(l, d))).join(','); });
  return [CSV_COLUMNS.map(([h]) => h).join(','), ...rows].join('\r\n');
}

// ---------- report ----------

const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : '-');

export const COVERAGE_FIELDS = [
  ['Website', (l) => Boolean(l.website)],
  ['Type = direct lender', (l) => l.type === 'direct_lender'],
  ['Activity (loan count)', (l) => l.activity?.loans != null],
  ['Decision maker', (l) => Boolean(l.decisionMaker)],
  ['Decision maker confirmed (2 sources)', (l) => Boolean(l.decisionMaker?.confirmed)],
  ['Owner email (real: published or verified)', (l) => Boolean(realOwnerEmail(l))],
  ['Owner email verified', (l) => l.contacts?.owner?.email?.status === 'verified'],
  ['Owner phone', (l) => Boolean(l.contacts?.owner?.phone)],
  ['Owner WhatsApp', (l) => Boolean(l.contacts?.owner?.whatsapp)],
  ['Any WhatsApp', (l) => whatsappNumbers(l).length > 0],
  ['Business phone', (l) => (l.contacts?.business?.phones || []).length > 0],
  ['Business email', (l) => Boolean(bestBusinessEmail(l))],
  ['Dialer phone (owner or business)', (l) => Boolean(dialerFields(l).phone)],
  ['Owner LinkedIn', (l) => Boolean(l.linkedin?.owner)],
  ['Owner LinkedIn confirmed', (l) => l.linkedin?.owner?.confidence === 'confirmed'],
  ['Company LinkedIn', (l) => Boolean(l.linkedin?.company)],
  ['Any social', (l) => Object.values(l.socials || {}).some(Boolean)],
  ['Google Ads known', (l) => l.signals?.googleAds?.running != null],
  ['Google profile (reviews)', (l) => l.signals?.gbp?.reviews != null],
  ['Traffic tier', (l) => Boolean(l.signals?.traffic?.tier)],
  ['CrUX checked', (l) => Boolean(l.signals?.traffic?.cruxChecked)],
  ['Visit band (estimate)', (l) => Boolean(l.signals?.traffic?.visitBand)],
  ['Organic search checked', (l) => Boolean(l.signals?.organic?.checked)],
  ['Meta ads known', (l) => l.signals?.metaAds?.running != null],
  ['Marketing verdict', (l) => Boolean(l.signals?.marketing?.verdict)],
  ['Grade', (l) => Boolean(l.score?.grade)],
  ['Why-fit sentence', (l) => Boolean(l.score?.whyFit)],
  ['Grok checked', (l) => Boolean(l.grok?.checkedAt)],
];

export function buildReport(state, { evalResult } = {}) {
  const all = state.lenders || [];
  const active = all.filter((l) => !l.blocked);
  const lines = [];
  lines.push(`# Lender run: ${state.name}`, '');
  lines.push(`- Folder: \`${state.runDir || ''}\``);
  lines.push(`- Status: **${state.status || 'unknown'}**${state.stopReason ? ` (${state.stopReason})` : ''}`);
  lines.push(`- Started ${state.createdAt || '-'}, updated ${state.updatedAt || new Date().toISOString()}`);
  if (state.opts) lines.push(`- Options: states ${(state.opts.states || []).join(',') || '-'}, counties ${(state.opts.counties || []).join(',') || '-'}, limit ${state.opts.limit ?? '-'}${state.opts.onlyGold ? ', gold set only' : ''}`);
  if (state.missing?.length) lines.push(`- Stage modules not available (skipped): ${state.missing.join(', ')}`);
  lines.push('');

  lines.push('## Stages', '', '| Stage | Done | Lenders in | Ran | Errors | Skipped | Time |', '|---|---|---|---|---|---|---|');
  for (const [stage, s] of Object.entries(state.stageStats || {})) {
    lines.push(`| ${stage} | ${state.done?.[stage] ? 'yes' : 'no'} | ${s.in ?? '-'} | ${s.ran ?? '-'} | ${s.errors ?? 0} | ${s.skipped ?? 0} | ${s.ms != null ? `${Math.round(s.ms / 1000)}s` : '-'} |`);
  }
  lines.push('', `Lenders: ${all.length} total, ${active.length} kept, ${all.length - active.length} blocked.`, '');

  const blocked = {};
  for (const l of all) if (l.blocked) blocked[l.blocked] = (blocked[l.blocked] || 0) + 1;
  lines.push('## Blocked reasons', '');
  if (!Object.keys(blocked).length) lines.push('None.');
  else for (const [k, n] of Object.entries(blocked).sort((a, b) => b[1] - a[1])) lines.push(`- ${k}: ${n}`);
  lines.push('');

  const grades = { A: 0, B: 0, C: 0, none: 0 };
  for (const l of active) grades[l.score?.grade || 'none'] += 1;
  lines.push('## Grades', '', '| Grade | Lenders |', '|---|---|');
  for (const [g, n] of Object.entries(grades)) lines.push(`| ${g} | ${n} |`);
  lines.push('');

  lines.push(`## Field coverage (${active.length} kept lenders)`, '', '| Field | Count | Coverage |', '|---|---|---|');
  for (const [label, f] of COVERAGE_FIELDS) {
    const n = active.filter((l) => { try { return f(l); } catch { return false; } }).length;
    lines.push(`| ${label} | ${n} | ${pct(n, active.length)} |`);
  }
  lines.push('');

  const statuses = {};
  for (const l of active) { const s = l.contacts?.owner?.email?.status; if (s) statuses[s] = (statuses[s] || 0) + 1; }
  lines.push('Owner email statuses: ' + (Object.entries(statuses).map(([k, n]) => `${k} ${n}`).join(', ') || 'none') + '. Only real owner emails (published on a page, or a confirmed mailbox) are shown; guesses never.', '');

  if (state.grok?.batches?.length) {
    lines.push('## Grok bot', '');
    for (const b of state.grok.batches) lines.push(`- ${b.runId}: ${b.refs?.length || 0} lenders, mode ${b.mode}, status **${b.status}**${b.error ? ` (${b.error})` : ''}${b.reportedAt ? `, reported ${b.reportedAt}` : ''}${b.applied != null ? `, ${b.applied} applied, ${b.conflicts || 0} conflicts` : ''}`);
    lines.push('');
  }

  lines.push('## Evaluation against the gold set', '');
  lines.push(evalResult ? formatEvalMarkdown(evalResult) : 'No gold lenders in this run.');
  lines.push('');

  const top = rankLenders(all).slice(0, 15);
  if (top.length) {
    lines.push('## Top leads', '', '| # | Grade | Points | Company | Decision maker | Why |', '|---|---|---|---|---|---|');
    for (const l of top) lines.push(`| ${l.rank} | ${l.score?.grade || '-'} | ${l.score?.points ?? '-'} | ${(l.company || l.id || '').replace(/\|/g, '/')} | ${l.decisionMaker ? `${l.decisionMaker.name} (${l.decisionMaker.title || '?'})${l.decisionMaker.confirmed ? '' : ' unconfirmed'}` : '-'} | ${(l.score?.whyFit || '').replace(/\|/g, '/').slice(0, 160)} |`);
    lines.push('');
  }
  return lines.join('\n');
}

/** Write leads.csv, leads.json, report.md into the run folder. Returns the file paths. */
export function writeOutputs(runDir, state, { gold } = {}) {
  rankLenders(state.lenders || []);
  let evalResult = null;
  try {
    const g = gold || loadGold();
    const r = evaluateRun(state.lenders || [], g);
    if (r.matched > 0) evalResult = r;
  } catch { /* no gold file */ }
  state.eval = evalResult ? { at: new Date().toISOString(), summary: evalResult.summary } : null;
  const files = { csv: path.join(runDir, 'leads.csv'), json: path.join(runDir, 'leads.json'), report: path.join(runDir, 'report.md') };
  writeFileAtomic(files.csv, '\uFEFF' + toLenderCsv(state.lenders || []));
  const sorted = [...(state.lenders || [])].sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9));
  writeJson(files.json, sorted.map(withoutGuesses));
  writeFileAtomic(files.report, buildReport({ ...state, runDir }, { evalResult }));
  return files;
}

/** Meta Ad Library search for a company (active US ads), for a person to open; Meta blocks automated reads. */
export function metaAdLibraryUrl(company) {
  const q = String(company || '').replace(/\b(LLC|L\.L\.C\.|INC|Inc\.?|Corp\.?|Corporation|Co\.)\s*$/i, '').trim();
  return q ? `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&search_type=keyword_unordered&q=${encodeURIComponent(q)}` : null;
}
