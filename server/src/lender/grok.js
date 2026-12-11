// Grok bot integration (our Grok Pro "routine"), same protocol as the admin's bots
// (same job/report protocol as the admin portal's bots):
//   leadgen → POST GROK_BOT_WEBHOOK_URL   Authorization: Bearer <GROK_BOT_KEY>   body = buildGrokJob(...)
//   bot     → POST <reportTo>              Authorization: Bearer <one-time token>  body = { runId, summary, items }
// reportTo = LEADGEN_PUBLIC_URL + /api/lender/grok-report. Without a webhook (or without a public URL) the job is
// written to runs/<run>/grok-job.json + grok-job.txt for pasting into Grok by hand; the answer is merged with
// scripts/lender/grok-import.js. Grok counts as ONE independent source; it never replaces a confirmed value.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sameName, splitFullName, isLeadershipTitle, countIndependent, normName } from './schema.js';
import { readJson, writeJson, writeFileAtomic, runsDir, loadState, saveState } from './export.js';
import { applyResearch } from './research.js';
import { trace, clearTrace, TOOLS } from './trace.js';
import { marketingSummary } from './signals/marketing.js';

export const MAX_ITEMS = 500;
export const DEFAULT_BATCH = 25;
export const BOT_NAME = 'Lender lead checker';

export const GLOBAL_RULES = [
  'Read public pages only. Never send, post, comment, like, follow, connect, buy, delete, sign in or submit forms. Never contact the lenders.',
  'Never include passwords, keys or private data (home addresses, personal family details) in the report.',
  'Give the source page URL for every fact. A fact without a source URL is not used.',
  'A blank beats a wrong value: if you are not sure, leave the field null. Never guess a name, email, phone or URL.',
  'Only report a LinkedIn URL that you actually saw (in search results or linked from their site) for that exact person or company.',
  'If part of the task cannot be done, skip it and say why in the summary.',
];

// One item per lender. Flat keys, so answers in the older shape still merge; null when not found.
export const ITEM_FIELDS = {
  ref: 'copy the ref exactly',
  company: 'company name as found',
  decisionMakerName: 'full name of the owner / founder / CEO / president / managing member',
  decisionMakerTitle: 'exact title',
  decisionMakerAgrees: 'true if our name is right, false if wrong, null if unsure',
  decisionMakerSourceUrl: 'best page naming them with that title',
  decisionMakerSourceUrls: 'up to 3 pages on DIFFERENT sites naming them (state register, press, LinkedIn result, their site)',
  ownerLinkedinUrl: 'https://www.linkedin.com/in/... of that person',
  ownerLinkedinSourceUrl: 'where you saw it',
  ownerXUrl: 'owner X profile',
  ownerInstagramUrl: 'owner Instagram profile',
  ownerEmail: 'ONLY if printed on a public page',
  ownerEmailSourceUrl: 'that page',
  ownerPhone: 'direct phone ONLY if printed on a public page',
  ownerPhoneSourceUrl: 'that page',
  ownerWhatsapp: 'owner WhatsApp number ONLY if printed on a public page (wa.me link or "WhatsApp: +1 ...")',
  ownerWhatsappSourceUrl: 'that page',
  companyLinkedinUrl: 'https://www.linkedin.com/company/...',
  companyLinkedinSourceUrl: 'where you saw it',
  xUrl: 'company X',
  instagramUrl: 'company Instagram',
  facebookUrl: 'company Facebook',
  googleAdsRunning: 'true/false/null: search ads running now',
  googleAdsEvidence: 'e.g. "Ads Transparency: 12 ads, last shown 2026-12-01"',
  googleAdsSourceUrl: 'Ads Transparency URL',
  metaAdsRunning: 'true/false/null: Facebook/Instagram ads active now in the Meta Ad Library (US); null if unsure',
  metaAdsCount: 'number of active ads you saw for THIS company (null if unsure)',
  metaAdsEvidence: 'e.g. "Meta Ad Library: 3 active ads by Acme Lending, started Nov 2026"',
  metaAdsSourceUrl: 'the Meta Ad Library URL you opened',
  trafficMonthlyVisits: 'published ESTIMATE, last 3 months: [{"month":"YYYY-MM","visits":1234}]',
  trafficSource: 'who published it (e.g. Similarweb)',
  trafficSourceUrl: 'that page',
  news: 'up to 3 from the last 12 months: [{"date":"YYYY-MM-DD","headline":"...","url":"..."}]',
  notes: 'one sentence if important (closed, broker not lender, ...)',
};

/** Empty item shown in the prompt: shorter than the field descriptions, and exactly the shape to return. */
export const ITEM_TEMPLATE = {
  ref: '', company: null, decisionMakerName: null, decisionMakerTitle: null, decisionMakerAgrees: null,
  decisionMakerSourceUrl: null, decisionMakerSourceUrls: [], ownerLinkedinUrl: null, ownerLinkedinSourceUrl: null,
  ownerXUrl: null, ownerInstagramUrl: null, ownerEmail: null, ownerEmailSourceUrl: null, ownerPhone: null, ownerPhoneSourceUrl: null,
  ownerWhatsapp: null, ownerWhatsappSourceUrl: null, companyLinkedinUrl: null, companyLinkedinSourceUrl: null, xUrl: null, instagramUrl: null, facebookUrl: null,
  googleAdsRunning: null, googleAdsEvidence: null, googleAdsSourceUrl: null,
  metaAdsRunning: null, metaAdsCount: null, metaAdsEvidence: null, metaAdsSourceUrl: null,
  trafficMonthlyVisits: [], trafficSource: null, trafficSourceUrl: null, news: [], notes: null,
};

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

export function grokSettings(env = process.env) {
  return {
    webhookUrl: (env.GROK_BOT_WEBHOOK_URL || '').trim() || null,
    key: (env.GROK_BOT_KEY || '').trim().replace(/^Authorization:\s*/i, '').replace(/^Bearer\s+/i, '') || null,
    publicUrl: (env.LEADGEN_PUBLIC_URL || '').trim().replace(/\/$/, '') || null,
  };
}

export const reportUrl = (env = process.env) => {
  const { publicUrl } = grokSettings(env);
  return publicUrl ? `${publicUrl}/api/lender/grok-report` : null;
};

/** 'webhook' when the routine and a public report URL are configured, else 'manual'. */
export function grokMode(env = process.env) {
  const s = grokSettings(env);
  return s.webhookUrl && s.key && s.publicUrl ? 'webhook' : 'manual';
}

function lenderLine(l, i) {
  const dm = l.decisionMaker;
  const parts = [
    `${i + 1}. ref=${l.id}`,
    l.company || '?',
    l.website || l.domain || 'no website',
    [l.hq?.city, l.hq?.state].filter(Boolean).join(', ') || null,
  ].filter(Boolean);
  let s = parts.join(' | ');
  if (dm?.name) s += ` | we think the decision maker is ${dm.name}${dm.title ? `, ${dm.title}` : ''}${dm.confirmed ? '' : ' (please confirm)'}`;
  else s += ' | decision maker unknown (please find)';
  if (l.linkedin?.owner?.url) s += ` | owner LinkedIn we have: ${l.linkedin.owner.url} (check it is the same person)`;
  // What we still lack for the owner, so the check spends its time there.
  const o = l.contacts?.owner || {};
  const need = [
    !(o.email?.status === 'verified' || (/^(published|grok_published)/.test(o.email?.source || '') && o.email?.url)) && 'owner email',
    !o.phone && 'owner direct phone',
    !o.whatsapp && 'owner WhatsApp',
    !l.linkedin?.owner?.url && 'owner LinkedIn',
  ].filter(Boolean);
  if (dm?.name && need.length) s += ` | still missing: ${need.join(', ')}`;
  return s;
}

/** Lender facts sent in settings.lenders (only what the bot needs). */
const lenderBrief = (l) => ({
  ref: l.id, company: l.company, website: l.website || null, city: l.hq?.city || null, state: l.hq?.state || null,
  knownDecisionMaker: l.decisionMaker ? { name: l.decisionMaker.name, title: l.decisionMaker.title || null, confirmed: Boolean(l.decisionMaker.confirmed) } : null,
  knownOwnerLinkedin: l.linkedin?.owner?.url || null,
  knownCompanyLinkedin: l.linkedin?.company?.url || null,
});

export function taskText(lenders) {
  return [
    `Second and third check of ${lenders.length} small US private / hard-money / DSCR lenders. For EACH lender, from public pages:`,
    '1. Owner: confirm or correct the owner / founder / CEO / president / managing member (full name, exact title). Give up to 3 source URLs on DIFFERENT sites (state business register, press, LinkedIn search result, their own site).',
    '2. The owner\'s LinkedIn /in/ URL, X and Instagram; the company\'s LinkedIn /company/ URL, X, Instagram, Facebook. Only URLs you actually saw; do not sign in.',
    '3. Owner email, direct phone and WhatsApp number ONLY if printed on a public page (their site, a directory profile, a press release); give that page. Never guess or build an address or number.',
    '4. Google Ads now: open https://adstransparency.google.com/?region=US&domain=<domain> and search the brand.',
    '4b. Meta (Facebook/Instagram) ads now: open https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&q=<company name> and report only what you saw for THIS company (same name / page as the lender): metaAdsRunning, metaAdsCount, metaAdsEvidence, metaAdsSourceUrl. Null if the page did not load or you are unsure; never guess.',
    '5. Website traffic: a PUBLISHED estimate of monthly visits for the last 3 months (Similarweb, Semrush, ...) with its URL. Never invent numbers; null if none.',
    '6. Up to 3 news items from the last 12 months.',
    'Exactly one item per lender, same order, "ref" copied.',
    '',
    'Lenders:',
    ...lenders.map(lenderLine),
    '',
    'Item (JSON; null or [] when not found):',
    JSON.stringify(ITEM_TEMPLATE),
    '',
    'Summary: lenders checked, owners confirmed / corrected, anything you could not do.',
  ].join('\n');
}

/** One batch job (20-50 lenders) in the admin's job shape. */
export function buildGrokJob(lenders, { runId = crypto.randomUUID(), reportTo = null, token = null } = {}) {
  if (!lenders?.length) throw new Error('no lenders for the Grok job');
  return {
    runId,
    test: false,
    bot: BOT_NAME,
    task: taskText(lenders),
    rules: GLOBAL_RULES,
    settings: { lenders: lenders.map(lenderBrief), itemFields: ITEM_FIELDS },
    reportTo,
    reportHeader: token ? `Authorization: Bearer ${token}` : null,
  };
}

/** Paste-ready prompt for manual mode (Grok chat). */
export function grokPrompt(job) {
  return [
    `Job ${job.runId} — ${job.bot}`,
    '',
    job.task,
    '',
    'Rules:',
    ...job.rules.map((r) => `- ${r}`),
    '',
    'Answer with ONE JSON object only, no other text:',
    `{ "runId": "${job.runId}", "summary": "...", "items": [ { ...one object per lender in the item format above... } ] }`,
  ].join('\n');
}

/** Send a job to the routine's webhook. Never logs the key. */
export async function sendGrokJob(job, { webhookUrl, key, fetchImpl = fetch } = {}) {
  try {
    const r = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(job),
      signal: AbortSignal.timeout(20000),
    });
    if (r.ok) return { ok: true, error: null };
    const why = r.status === 401 || r.status === 403 ? ' (wrong key?)' : r.status === 404 ? ' (wrong address, or the routine was deleted)' : r.status === 429 ? ' (rate limit)' : '';
    return { ok: false, error: `Grok answered ${r.status}${why}: ${(await r.text().catch(() => '')).slice(0, 200)}` };
  } catch (e) {
    return { ok: false, error: `Could not reach Grok: ${String(e?.message || e).slice(0, 200)}` };
  }
}

/** The bot's report → { runId, summary, items, failed } or { error }. Accepts a pasted answer (string). */
export function parseGrokReport(body, { requireRunId = true } = {}) {
  let b = body;
  if (typeof b === 'string') {
    const text = b.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    try { b = JSON.parse(text); } catch {
      const m = text.match(/\{[\s\S]*\}/);
      try { b = m ? JSON.parse(m[0]) : null; } catch { b = null; }
    }
  }
  if (Array.isArray(b)) b = { items: b };
  if (!b || typeof b !== 'object') return { error: 'body must be JSON' };
  const runId = String(b.runId || '');
  if (requireRunId && !/^[0-9a-f-]{36}$/i.test(runId)) return { error: 'runId missing or invalid' };
  const items = Array.isArray(b.items) ? b.items.filter((x) => x && typeof x === 'object').slice(0, MAX_ITEMS) : [];
  const summary = String(b.summary ?? b.error ?? '').slice(0, 4000);
  const failed = !!b.error || b.status === 'failed' || b.ok === false;
  return { runId: runId || null, summary, items, failed };
}

// ---------- merging ----------

const httpUrl = (u) => { try { const x = new URL(String(u).trim()); return /^https?:$/.test(x.protocol) ? x.toString() : null; } catch { return null; } };
const urlOn = (u, re) => { const x = httpUrl(u); return x && re.test(new URL(x).hostname) ? x : null; };
const LI_HOST = /(^|\.)linkedin\.com$/i;
export const liOwnerUrl = (u) => { const x = urlOn(u, LI_HOST); return x && /\/in\/[^/?#]+/i.test(x) ? x.split(/[?#]/)[0] : null; };
export const liCompanyUrl = (u) => { const x = urlOn(u, LI_HOST); return x && /\/company\/[^/?#]+/i.test(x) ? x.split(/[?#]/)[0] : null; };
const sameUrl = (a, b) => {
  const n = (u) => String(u || '').toLowerCase().replace(/^https?:\/\/(www\.|[a-z]{2}\.)?/, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
  return Boolean(a && b && n(a) === n(b));
};
const SOCIAL_HOSTS = { x: /(^|\.)(x|twitter)\.com$/i, instagram: /(^|\.)instagram\.com$/i, facebook: /(^|\.)facebook\.com$/i };
const str = (v) => (v == null ? null : String(v).trim() || null);
// '+1 (305) 555-1212' / '13055551212' / 'wa.me/13055551212' -> '+13055551212' (US numbers only).
const usE164 = (v) => {
  const d = String(v || '').replace(/^.*wa\.me\//i, '').replace(/\D/g, '');
  return d.length === 10 ? `+1${d}` : d.length === 11 && d.startsWith('1') ? `+${d}` : null;
};
const bool = (v) => (v === true || v === 'true' ? true : v === false || v === 'false' ? false : null);

/**
 * Grok's published traffic estimate -> { monthlyVisits3mAvg, months: [{ month, visits }], source, url, note } | null.
 * Needs a source page and at least one month with a number; uses the 3 most recent months.
 */
export function trafficEstimate(item) {
  const url = httpUrl(item?.trafficSourceUrl);
  if (!url || !Array.isArray(item.trafficMonthlyVisits)) return null;
  const months = item.trafficMonthlyVisits
    .map((m) => ({ month: str(m?.month)?.slice(0, 7) || null, visits: Number(String(m?.visits ?? '').replace(/[,\s]/g, '')) }))
    .filter((m) => m.month && /^\d{4}-(0[1-9]|1[0-2])$/.test(m.month) && Number.isFinite(m.visits) && m.visits >= 0)
    .sort((a, b) => b.month.localeCompare(a.month))
    .filter((m, i, a) => a.findIndex((x) => x.month === m.month) === i)
    .slice(0, 3);
  if (!months.length) return null;
  const avg = Math.round(months.reduce((s, m) => s + m.visits, 0) / months.length);
  return { monthlyVisits3mAvg: avg, months, source: str(item.trafficSource)?.slice(0, 80) || null, url, note: 'estimate' };
}

export const metaAdLibraryUrl = (q) => `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&q=${encodeURIComponent(String(q || '').trim())}`;
const META_LIBRARY = /^https?:\/\/(www\.|m\.)?facebook\.com\/ads\/library\/?/i;

/**
 * Grok's look at the Meta Ad Library -> { running, count, evidence, url, source: 'grok' } | { ignored: reason } | null.
 * Needs running true/false (or a count) AND a Meta Ad Library URL; a count above 0 with running=false is dropped.
 */
export function metaAdsFinding(item) {
  const running = bool(item?.metaAdsRunning);
  const raw = item?.metaAdsCount;
  const n = raw == null || raw === '' ? null : Number(String(raw).replace(/[,\s+]/g, ''));
  const count = Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
  if (running == null && count == null) return null;
  const url = httpUrl(item?.metaAdsSourceUrl);
  if (!url || !META_LIBRARY.test(url)) return { ignored: 'Meta ads answer given without a Meta Ad Library URL (ignored)' };
  if (running === false && count > 0) return { ignored: `Meta ads answer inconsistent: not running but ${count} ads (ignored)` };
  const r = running ?? (count > 0);
  return { running: r, count: count ?? (r ? null : 0), evidence: str(item.metaAdsEvidence)?.slice(0, 300) || (r ? 'active ads seen in the Meta Ad Library' : 'no active ads in the Meta Ad Library'), url, source: 'grok' };
}

/** Find the lender an item is about: ref (id/domain) first, then company name. */
export function findLenderForItem(lenders, item) {
  const ref = str(item.ref)?.toLowerCase();
  if (ref) {
    const hit = lenders.find((l) => String(l.id).toLowerCase() === ref || (l.domain && l.domain.toLowerCase() === ref));
    if (hit) return hit;
  }
  const c = str(item.company);
  if (c) {
    const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    return lenders.find((l) => norm(l.company) === norm(c)) || null;
  }
  return null;
}

function addPerson(lender, { name, title, url }) {
  lender.people = lender.people || [];
  let p = lender.people.find((x) => sameName(x.name, name));
  if (!p) { p = { name, title: title || null, sources: [] }; lender.people.push(p); }
  if (!p.title && title) p.title = title;
  if (!p.sources.some((s) => s.source === 'grok' && s.url === url)) p.sources.push({ source: 'grok', url, detail: title || null });
  return p;
}

/** Fallback when builder C's recomputeDecisionMaker isn't available: same name → add source, recount. */
function simpleRecompute(lender, { name, title, url, urls = [url] }) {
  const dm = lender.decisionMaker;
  if (dm && sameName(dm.name, name)) {
    dm.sources = [...(dm.sources || [])];
    for (const u of urls) if (!dm.sources.some((s) => s.source === 'grok' && s.url === u)) dm.sources.push({ source: 'grok', url: u, detail: title || null });
    if (!dm.title && title) dm.title = title;
    dm.confirmed = Boolean(dm.confirmed || (isLeadershipTitle(dm.title || title) && countIndependent(dm.sources) >= 2));
    return;
  }
  if (!dm) {
    const p = (lender.people || []).find((x) => sameName(x.name, name));
    const sources = p ? p.sources : [{ source: 'grok', url, detail: title || null }];
    const t = isLeadershipTitle(title) ? title : p?.title;
    if (!isLeadershipTitle(t)) return;
    const { firstName, lastName } = splitFullName(p?.name || name);
    lender.decisionMaker = { name: p?.name || name, firstName, lastName, title: t, sources: sources.map((s) => ({ ...s })), confirmed: countIndependent(sources) >= 2 };
  }
}

/**
 * Merge one Grok item into a lender (mutates). Grok = one independent source; never overwrites a confirmed
 * value with a different one; conflicts go to lender.notes. Returns { applied: [], conflicts: [] }.
 * deps.recompute: builder C's recomputeDecisionMaker(lender) (optional).
 */
export function applyGrokItem(lender, item, { runId = null, now = new Date().toISOString(), recompute = null } = {}) {
  const applied = []; const conflicts = [];
  const note = (m) => { const t = `grok: ${m}`; lender.notes = lender.notes || []; if (!lender.notes.includes(t)) lender.notes.push(t); };
  const conflict = (m) => { conflicts.push(m); note(`conflict: ${m}`); };
  const sources = new Set();
  const src = (u) => { const x = httpUrl(u); if (x) sources.add(x); return x; };

  // 1. Decision maker (all URLs Grok gives are ONE source family: grok)
  const before = lender.decisionMaker ? JSON.parse(JSON.stringify(lender.decisionMaker)) : null;
  const agrees = bool(item.decisionMakerAgrees);
  // "Agrees" with source URLs but no name repeated = the name we sent.
  const name = str(item.decisionMakerName) || (agrees === true && before ? before.name : null);
  const title = str(item.decisionMakerTitle);
  const dmUrls = [...new Set([item.decisionMakerSourceUrl, ...(Array.isArray(item.decisionMakerSourceUrls) ? item.decisionMakerSourceUrls : [])].map(src).filter(Boolean))].slice(0, 4);
  const dmUrl = dmUrls[0] || null;
  if (name && dmUrl && normName(name).includes(' ')) {
    // Keep the current decision maker's evidence in people so a recompute sees it.
    if (before && !(lender.people || []).some((p) => sameName(p.name, before.name))) {
      lender.people = [...(lender.people || []), { name: before.name, title: before.title || null, sources: (before.sources || []).map((s) => ({ ...s, detail: s.detail ?? before.title ?? null })) }];
    }
    for (const u of dmUrls) addPerson(lender, { name, title, url: u });
    if (recompute) recompute(lender); else simpleRecompute(lender, { name, title, url: dmUrl, urls: dmUrls });
    let after = lender.decisionMaker;
    const grokSaysOther = before && !sameName(before.name, name);
    if (before && (!after || (!sameName(before.name, after.name) && (before.confirmed || !after.confirmed)))) {
      lender.decisionMaker = before; // Grok alone never displaces the current decision maker
      after = before;
    }
    if (grokSaysOther) {
      if (after && !sameName(before.name, after.name)) {
        note(`decision maker changed from ${before.name} to ${after.name} (now confirmed by 2 sources incl. Grok)`);
        applied.push('decisionMaker');
      } else {
        conflict(`decision maker: we have ${before.name}${before.confirmed ? ' (confirmed)' : ''}, Grok says ${name}${title ? ` (${title})` : ''} — ${dmUrl}`);
      }
    } else if (after && (!before || (!before.confirmed && after.confirmed) || (after.sources || []).length > (before?.sources || []).length)) {
      applied.push(before ? (after.confirmed && !before.confirmed ? 'decisionMaker confirmed' : 'decisionMaker source') : 'decisionMaker');
    }
    if (before && after && sameName(before.name, after.name) && before.confirmed && !after.confirmed) after.confirmed = true;
  } else if (name && !dmUrl) {
    note(`decision maker ${name} given without a source URL (ignored)`);
  } else if (agrees === false && before) {
    conflict(`Grok says ${before.name} is not the decision maker (no alternative given)`);
  }

  const dm = lender.decisionMaker;
  const grokNamesDm = Boolean(dm && name && sameName(dm.name, name));

  // 2. Owner LinkedIn
  lender.linkedin = lender.linkedin || { company: null, owner: null };
  const liOwner = liOwnerUrl(item.ownerLinkedinUrl);
  if (item.ownerLinkedinUrl && !liOwner) note(`owner LinkedIn ignored (not a /in/ URL): ${String(item.ownerLinkedinUrl).slice(0, 120)}`);
  if (liOwner) {
    src(item.ownerLinkedinSourceUrl);
    sources.add(liOwner);
    const cur = lender.linkedin.owner;
    if (cur && sameUrl(cur.url, liOwner)) {
      if (cur.confidence !== 'confirmed' && dm?.confirmed) { cur.confidence = 'confirmed'; cur.source = `${cur.source || 'search'}+grok`; applied.push('linkedin.owner confirmed'); }
    } else if (cur) {
      conflict(`owner LinkedIn: we have ${cur.url} (${cur.confidence}), Grok says ${liOwner}`);
    } else if (dm && (grokNamesDm || agrees === true || (!name && agrees !== false))) {
      lender.linkedin.owner = { url: liOwner, confidence: 'likely', source: 'grok' };
      applied.push('linkedin.owner');
    } else {
      note(`owner LinkedIn ${liOwner} not used (no matching decision maker)`);
    }
  }

  // 3. Company LinkedIn
  const liCo = liCompanyUrl(item.companyLinkedinUrl);
  if (liCo) {
    src(item.companyLinkedinSourceUrl);
    sources.add(liCo);
    const cur = lender.linkedin.company;
    if (cur && sameUrl(cur.url, liCo)) {
      if (cur.confidence !== 'confirmed') { cur.confidence = 'confirmed'; cur.source = `${cur.source || 'search'}+grok`; applied.push('linkedin.company confirmed'); }
    } else if (cur) {
      if (cur.confidence === 'confirmed') conflict(`company LinkedIn: we have ${cur.url} (confirmed), Grok says ${liCo}`);
      else conflict(`company LinkedIn: we have ${cur.url}, Grok says ${liCo}`);
    } else {
      lender.linkedin.company = { url: liCo, confidence: 'likely', source: 'grok' };
      applied.push('linkedin.company');
    }
  }

  // 4. Socials
  lender.socials = lender.socials || { instagram: null, facebook: null, x: null, youtube: null, tiktok: null };
  for (const [key, field] of [['x', 'xUrl'], ['instagram', 'instagramUrl'], ['facebook', 'facebookUrl']]) {
    const u = urlOn(item[field], SOCIAL_HOSTS[key]);
    if (!u) continue;
    sources.add(u);
    const cur = lender.socials[key];
    if (!cur) { lender.socials[key] = u; applied.push(`socials.${key}`); } else if (!sameUrl(cur, u)) conflict(`${key}: we have ${cur}, Grok says ${u}`);
  }
  // 4b. Owner's own X / Instagram (new field lender.ownerSocials), only for the decision maker Grok agrees on.
  const ownerOk = Boolean(dm && (grokNamesDm || agrees === true || (!name && agrees !== false)));
  for (const [key, field] of [['x', 'ownerXUrl'], ['instagram', 'ownerInstagramUrl']]) {
    const u = urlOn(item[field], SOCIAL_HOSTS[key]);
    if (!u) continue;
    if (!ownerOk) { note(`owner ${key} ${u} not used (no matching decision maker)`); continue; }
    sources.add(u);
    lender.ownerSocials = lender.ownerSocials || { x: null, instagram: null, facebook: null, source: 'grok' };
    const cur = lender.ownerSocials[key];
    if (!cur) { lender.ownerSocials[key] = u; applied.push(`ownerSocials.${key}`); } else if (!sameUrl(cur, u)) conflict(`owner ${key}: we have ${cur}, Grok says ${u}`);
  }

  // 5. Owner email / phone (published only; status unknown until verified)
  lender.contacts = lender.contacts || { business: { emails: [], phones: [], whatsapp: [] }, owner: { email: null, phone: null } };
  lender.contacts.owner = lender.contacts.owner || { email: null, phone: null };
  const email = str(item.ownerEmail)?.toLowerCase();
  const emailUrl = src(item.ownerEmailSourceUrl);
  if (email && /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(email)) {
    const cur = lender.contacts.owner.email;
    // Our value was only a pattern (even on a catch-all domain): a published address beats it.
    const ourGuess = cur && cur.status !== 'verified' && /pattern|format/.test(cur.source || '');
    if (!emailUrl) note(`owner email ${email} given without a source page (ignored)`);
    else if (cur && cur.value === email) {
      // Same address: now known to be printed somewhere. Status stays what the mail server said.
      if (!/^(published|grok_published)/.test(cur.source || '')) { cur.source = 'grok_published'; cur.url = emailUrl; applied.push('contacts.owner.email published'); }
    } else if (!cur || cur.status === 'guess' || cur.status === 'invalid' || ourGuess) {
      lender.contacts.owner.email = { value: email, status: 'unknown', source: 'grok_published', url: emailUrl };
      applied.push('contacts.owner.email');
      if (cur) note(`owner email: replaced our ${cur.status} pattern ${cur.value} with ${email} published at ${emailUrl} (unverified)`);
    } else conflict(`owner email: we have ${cur.value} (${cur.status}), Grok found ${email} published at ${emailUrl}`);
  }
  const phone = str(item.ownerPhone);
  const phoneUrl = src(item.ownerPhoneSourceUrl);
  if (phone && phoneUrl) {
    const digits = phone.replace(/\D/g, '');
    const e164 = digits.length === 10 ? `+1${digits}` : digits.length === 11 && digits.startsWith('1') ? `+${digits}` : null;
    const cur = lender.contacts.owner.phone;
    if (!cur && e164) { lender.contacts.owner.phone = { value: phone, e164, type: null, source: 'grok_published', url: phoneUrl, confidence: 'likely' }; applied.push('contacts.owner.phone'); } else if (cur && e164 && cur.e164 !== e164) conflict(`owner phone: we have ${cur.value}, Grok found ${phone} at ${phoneUrl}`);
  }
  // Owner WhatsApp: only a number Grok saw printed (with that page), for the decision maker Grok agrees on.
  const wa = str(item.ownerWhatsapp);
  const waUrl = httpUrl(item.ownerWhatsappSourceUrl);
  if (wa) {
    const e164 = usE164(wa);
    if (!waUrl) note(`owner WhatsApp ${wa} given without a source page (ignored)`);
    else if (!e164) note(`owner WhatsApp ${wa} is not a valid number (ignored)`);
    else if (!ownerOk) note(`owner WhatsApp ${wa} not used (no matching decision maker)`);
    else {
      sources.add(waUrl);
      const cur = lender.contacts.owner.whatsapp;
      if (!cur) { lender.contacts.owner.whatsapp = { value: wa, e164, source: 'grok_published', url: waUrl, who: dm.name }; applied.push('contacts.owner.whatsapp'); } else if (cur.e164 !== e164) conflict(`owner WhatsApp: we have ${cur.value}, Grok found ${wa} at ${waUrl}`);
    }
  }

  // 6. Google Ads (builder B's own check wins; Grok fills the unknown)
  const ads = bool(item.googleAdsRunning);
  const adsUrl = src(item.googleAdsSourceUrl);
  if (ads != null) {
    lender.signals = lender.signals || {};
    const cur = lender.signals.googleAds || { running: null, evidence: null, url: null };
    if (cur.running == null) {
      lender.signals.googleAds = { ...cur, running: ads, evidence: `grok: ${str(item.googleAdsEvidence) || (ads ? 'runs ads' : 'no ads found')}`, url: adsUrl || cur.url || null, source: 'grok' };
      applied.push('signals.googleAds');
    } else if (cur.running !== ads) conflict(`Google Ads: our check says ${cur.running ? 'running' : 'not running'}, Grok says ${ads ? 'running' : 'not running'}`);
  }

  // 6b. Meta (Facebook/Instagram) ads: only what Grok saw in the Meta Ad Library, with that URL.
  const meta = metaAdsFinding(item);
  if (meta?.ignored) note(meta.ignored);
  else if (meta) {
    sources.add(meta.url);
    lender.signals = lender.signals || {};
    lender.signals.metaAds = { ...meta, checkedAt: now };
    applied.push('signals.metaAds');
  }

  // 7. Website traffic: a published third-party ESTIMATE only (lender.signals.traffic.grokEstimate); builder B's
  // tier is never touched.
  const est = trafficEstimate(item);
  if (est) {
    sources.add(est.url);
    lender.signals = lender.signals || {};
    lender.signals.traffic = lender.signals.traffic || { tier: null, evidence: null };
    lender.signals.traffic.grokEstimate = est;
    applied.push('signals.traffic.grokEstimate');
  } else if (Array.isArray(item.trafficMonthlyVisits) && item.trafficMonthlyVisits.length && !httpUrl(item.trafficSourceUrl)) {
    note('traffic estimate given without a source page (ignored)');
  }

  // 8. News + raw findings
  const news = (Array.isArray(item.news) ? item.news : []).map((n) => ({ date: str(n?.date), headline: str(n?.headline)?.slice(0, 300) || null, url: httpUrl(n?.url) }))
    .filter((n) => n.url && n.headline).slice(0, 5);
  news.forEach((n) => sources.add(n.url));
  if (str(item.notes)) note(String(item.notes).slice(0, 300));
  const findings = {};
  for (const k of Object.keys(ITEM_FIELDS)) if (item[k] != null && k !== 'news') findings[k] = typeof item[k] === 'string' ? item[k].slice(0, 500) : item[k];
  findings.news = news;
  lender.grok = { checkedAt: now, runId, findings, sources: [...sources], applied, conflicts };
  // Marketing summary again: Grok may have added the Meta ads answer or the Google Ads status.
  if (lender.signals && (lender.signals.marketing || applied.some((a) => /^signals\.(metaAds|googleAds)/.test(a)))) {
    try { lender.signals.marketing = marketingSummary(lender.signals); } catch { /* the summary is optional */ }
  }
  lender.stages = { ...(lender.stages || {}), grok: now };
  applyResearch(lender, now);
  traceGrokItem(lender, item, applied, conflicts);
  return { applied, conflicts };
}

const GROK_FIELD_OF = [
  [/^decisionMaker/, 'owner'], [/^linkedin\.owner/, 'owner_linkedin'], [/^linkedin\.company/, 'company_linkedin'],
  [/^(socials|ownerSocials)\./, 'socials'], [/^contacts\.owner\.email/, 'owner_email'], [/^contacts\.owner\.(phone|whatsapp)/, 'owner_phone'],
  [/^signals\.googleAds/, 'google_ads'], [/^signals\.traffic/, 'traffic'], [/^signals\.metaAds/, 'marketing'],
];
const GROK_CONFLICT_OF = [
  [/^(decision maker|Grok says .* is not the decision maker)/i, 'owner'], [/^owner LinkedIn/i, 'owner_linkedin'], [/^company LinkedIn/i, 'company_linkedin'],
  [/^owner email/i, 'owner_email'], [/^owner (phone|WhatsApp)/i, 'owner_phone'], [/^Google Ads/i, 'google_ads'], [/^(owner )?(instagram|facebook|x|youtube|tiktok)/i, 'socials'],
];
const firstUrl = (s) => (String(s).match(/https?:\/\/\S+/) || [null])[0];

/** The Grok bot's answer for one lender as research-trail events (one per data point it touched or was asked about). */
function traceGrokItem(lender, item, applied, conflicts) {
  clearTrace(lender, 'grok');
  const T = (field, result, detail, url) => trace(lender, { stage: 'grok', field, layer: 'Grok bot second opinion', tool: TOOLS.grok, result, detail, url });
  const seen = new Set();
  for (const a of applied) {
    const f = GROK_FIELD_OF.find(([re]) => re.test(a))?.[1];
    if (!f) continue;
    seen.add(f);
    T(f, /confirmed|source|published/.test(a) ? 'confirmed' : 'found', `Grok ${/confirmed|source/.test(a) ? 'confirmed our value' : 'added'}: ${a}`, null);
  }
  for (const c of conflicts) {
    const f = GROK_CONFLICT_OF.find(([re]) => re.test(c))?.[1] || 'owner';
    seen.add(f);
    T(f, 'rejected', `disagreement kept for review (our value stays): ${c}`, firstUrl(c));
  }
  const asked = { owner: item?.decisionMakerName || item?.decisionMakerAgrees, owner_email: item?.ownerEmail, owner_phone: item?.ownerPhone, owner_linkedin: item?.ownerLinkedinUrl };
  for (const f of ['owner', 'owner_email', 'owner_phone', 'owner_linkedin']) {
    if (seen.has(f)) continue;
    T(f, 'none', asked[f] ? 'answer gave nothing usable (no source page, or same as ours)' : 'Grok found nothing for this');
  }
}

/**
 * Merge a parsed report into a run state (mutates). opts.refs limits matching to the batch's lenders.
 * Returns { matched, applied, conflicts, unknown: [refs] }.
 */
export function applyGrokReport(state, report, { refs = null, recompute = null, runId = null } = {}) {
  const pool = (state.lenders || []).filter((l) => !refs || refs.includes(l.id));
  const out = { matched: 0, applied: 0, conflicts: 0, unknown: [] };
  for (const item of report.items || []) {
    const l = findLenderForItem(pool, item) || (refs ? findLenderForItem(state.lenders || [], item) : null);
    if (!l) { out.unknown.push(str(item.ref) || str(item.company) || '?'); continue; }
    const r = applyGrokItem(l, item, { runId: runId || report.runId, recompute });
    out.matched += 1; out.applied += r.applied.length; out.conflicts += r.conflicts.length;
  }
  return out;
}

// ---------- run-level: send / receive / import ----------

const indexFile = () => path.join(runsDir(), 'grok-index.json');
function indexAdd(grokRunId, runDir) {
  const idx = readJson(indexFile(), {});
  // Path relative to the runs folder (runs/<workspace>/<date>-<name> in the app); old entries are plain folder names.
  idx[grokRunId] = path.relative(runsDir(), runDir).split(path.sep).join('/');
  writeJson(indexFile(), idx);
}
export function runDirForGrokRun(grokRunId) {
  const name = readJson(indexFile(), {})[grokRunId];
  return name ? path.join(runsDir(), name) : null;
}

/**
 * Grok stage for a run: batch the A/B lenders, then send each batch (webhook mode) or write
 * grok-job.json/.txt (manual mode). Records batches in state.grok.batches. Does not wait for answers.
 */
export async function startGrokStage(state, runDir, { lenders, batchSize = DEFAULT_BATCH, mode, env = process.env, fetchImpl = fetch, log = () => {} } = {}) {
  const targets = lenders || (state.lenders || []).filter((l) => !l.blocked && ['A', 'B'].includes(l.score?.grade));
  state.grok = state.grok || { batches: [] };
  if (!targets.length) { log('grok: no A/B lenders to check'); return { batches: [] }; }
  const size = Math.max(5, Math.min(50, batchSize));
  const want = mode || grokMode(env);
  const s = grokSettings(env);
  if (want === 'webhook' && !(s.webhookUrl && s.key && s.publicUrl)) log('grok: webhook mode needs GROK_BOT_WEBHOOK_URL, GROK_BOT_KEY and LEADGEN_PUBLIC_URL — using manual mode');
  const useWebhook = want === 'webhook' && s.webhookUrl && s.key && s.publicUrl;
  const batches = [];
  for (let i = 0; i < targets.length; i += size) {
    const group = targets.slice(i, i + size);
    const runId = crypto.randomUUID();
    const token = useWebhook ? crypto.randomBytes(32).toString('hex') : null;
    const job = buildGrokJob(group, { runId, reportTo: useWebhook ? reportUrl(env) : null, token });
    const batch = { runId, refs: group.map((l) => l.id), mode: useWebhook ? 'webhook' : 'manual', status: 'sent', sentAt: new Date().toISOString(), tokenHash: token ? sha(token) : null, error: null };
    indexAdd(runId, runDir);
    if (useWebhook) {
      const r = await sendGrokJob(job, { webhookUrl: s.webhookUrl, key: s.key, fetchImpl });
      if (!r.ok) { batch.status = 'failed'; batch.error = r.error; log(`grok: batch ${runId} not sent: ${r.error}`); } else log(`grok: batch ${runId} sent (${group.length} lenders)`);
    } else {
      batch.status = 'waiting_manual';
    }
    batches.push({ batch, job });
    state.grok.batches.push(batch);
    for (const l of group) {
      clearTrace(l, 'grok');
      trace(l, { stage: 'grok', field: 'owner', layer: 'Grok bot second opinion', tool: TOOLS.grok, result: batch.status === 'failed' ? 'failed' : 'skipped',
        detail: batch.status === 'failed' ? `could not send to the Grok bot: ${batch.error}` : batch.mode === 'webhook' ? 'sent to the Grok bot; answer not back yet' : 'Grok job written for manual pasting; answer not imported yet' });
    }
  }
  // Manual file always written (also handy as a record of what was asked in webhook mode; token hidden).
  const jobs = batches.map(({ job }) => ({ ...job, reportHeader: job.reportHeader ? 'Authorization: Bearer ••••' : null }));
  writeJson(path.join(runDir, 'grok-job.json'), { createdAt: new Date().toISOString(), mode: useWebhook ? 'webhook' : 'manual', batches: jobs });
  writeFileAtomic(path.join(runDir, 'grok-job.txt'), jobs.map((j, i) => `===== BATCH ${i + 1} of ${jobs.length} =====\n\n${grokPrompt(j)}`).join('\n\n\n'));
  if (!useWebhook) log(`grok: manual mode — paste ${path.join(runDir, 'grok-job.txt')} into Grok, save the answer as JSON, then run: node scripts/lender/grok-import.js ${path.basename(runDir)} <answer.json>`);
  return { batches: batches.map((b) => b.batch) };
}

async function rescoreAndExport(state, runDir, touched, { scoreLender, log = () => {} } = {}) {
  if (scoreLender) {
    for (const l of touched) {
      try { await scoreLender(l, { llm: process.env.LENDER_LLM !== 'false' }); } catch (e) { l.notes = [...(l.notes || []), `score: ${e.message}`]; }
    }
  }
  const { writeOutputs } = await import('./export.js');
  saveState(runDir, state);
  try { writeOutputs(runDir, state); } catch (e) { log(`export failed: ${e.message}`); }
}

async function stageHelpers() {
  const out = { recompute: null, scoreLender: null };
  try { out.recompute = (await import('./people/index.js')).recomputeDecisionMaker || null; } catch { /* builder C not there */ }
  try { out.scoreLender = (await import('./score.js')).scoreLender || null; } catch { /* builder B not there */ }
  return out;
}

/**
 * POST /api/lender/grok-report handler body: verifies the one-time token against the batch's hash,
 * merges, re-scores, re-exports. Throws errors with .status.
 */
export async function receiveGrokReport(body, bearer, { log = () => {}, helpers } = {}) {
  const p = parseGrokReport(body);
  if (p.error) throw Object.assign(new Error(p.error), { status: 400 });
  const runDir = runDirForGrokRun(p.runId);
  const state = runDir ? loadState(runDir) : null;
  const batch = state?.grok?.batches?.find((b) => b.runId === p.runId);
  const given = sha(bearer || '');
  const want = String(batch?.tokenHash || '');
  if (!batch || want.length !== given.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want))) {
    throw Object.assign(new Error('unknown run or wrong token'), { status: 401 });
  }
  if (batch.status === 'done') return { ok: true, already: true };
  return mergeReportIntoRun(state, runDir, batch, p, { log, helpers });
}

async function mergeReportIntoRun(state, runDir, batch, p, { log, helpers } = {}) {
  const h = helpers || await stageHelpers();
  const r = applyGrokReport(state, p, { refs: batch?.refs || null, recompute: h.recompute, runId: p.runId || batch?.runId });
  if (batch) Object.assign(batch, {
    status: p.failed ? 'failed' : 'done', reportedAt: new Date().toISOString(), summary: p.summary || null,
    error: p.failed ? (p.summary || 'The bot reported a failure') : null, applied: r.applied, conflicts: r.conflicts, items: p.items.length,
  });
  const touched = (state.lenders || []).filter((l) => l.grok?.runId === (p.runId || batch?.runId));
  state.done = state.done || {};
  if ((state.grok?.batches || []).every((b) => ['done', 'failed'].includes(b.status))) state.done.grok = new Date().toISOString();
  await rescoreAndExport(state, runDir, touched, { scoreLender: h.scoreLender, log });
  log(`grok: report ${p.runId || '(no runId)'} merged: ${r.matched} lenders, ${r.applied} facts applied, ${r.conflicts} conflicts${r.unknown.length ? `, unknown refs ${r.unknown.join(', ')}` : ''}`);
  return { ok: true, ...r };
}

/** Manual import of a pasted answer (file content or object). runId optional: matched by ref. */
export async function importGrokReport(runDir, answer, { log = () => {}, helpers } = {}) {
  const state = loadState(runDir);
  if (!state) throw new Error(`no state.json in ${runDir}`);
  const p = parseGrokReport(answer, { requireRunId: false });
  if (p.error) throw new Error(p.error);
  let batch = p.runId ? state.grok?.batches?.find((b) => b.runId === p.runId) : null;
  if (!batch && !p.runId) {
    // No runId: pick the batch whose refs best cover the items.
    const refs = new Set(p.items.map((i) => String(i.ref || '').toLowerCase()));
    batch = (state.grok?.batches || []).map((b) => ({ b, n: b.refs.filter((r) => refs.has(r.toLowerCase())).length }))
      .sort((a, b) => b.n - a.n).find((x) => x.n > 0)?.b || null;
  }
  return mergeReportIntoRun(state, runDir, batch, { ...p, runId: p.runId || batch?.runId || null }, { log, helpers });
}

export const _internal = { sha, indexFile, sameUrl };
export const grokJobFiles = (runDir) => ({ json: path.join(runDir, 'grok-job.json'), txt: path.join(runDir, 'grok-job.txt'), exists: fs.existsSync(path.join(runDir, 'grok-job.json')) });
