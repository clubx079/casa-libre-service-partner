// Score stage (builder B): A/B/C grade for "active but under-marketed lender whose owner is reachable".
// computeScore() is pure (unit-tested); scoreLender() adds the one-sentence whyFit (Claude haiku,
// grounded only on collected facts; template fallback without a key) and writes lender.score.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { httpJson } from '../http.js';
import { cacheGet, cacheSet } from './signals/cache.js';
import { MARKETING_TOOLS } from './signals/tags.js';
import { fillHq, fillRecency } from './hq.js';
import { allowSpend, claudeCost, getPaidSettings, paidCacheGet, paidCacheSet, recordSpend } from '../paid/index.js';
import { whyFitGate } from '../paid/gate.js';

/** All weights and thresholds in one place. Positive = better fit for Nick. */
export const WEIGHTS = {
  activity: { provenLoans: 15, directLender: 8, unknown: 0, recent90: 6, staleDays: 180, stale: -6 },
  ads: { notRunning: 20, stoppedRecently: 12, running: -25, unknown: 0 },
  reviews: { noProfile: 6, under10: 12, under50: 8, under150: 0, over150: -15, unknown: 0 },
  rating: { lowRating: 3 }, // rating < 4.0 with reviews: reputation work to sell
  traffic: { none: 10, low: 10, medium: -5, high: -20, unknown: 0 },
  site: { noPhone: 5, builder: 4, staleCopyright: 3, noMobile: 4, noSsl: 4, noForm: 2, thinOrBroken: 3, cap: 15, unreachable: -15 },
  marketing: { heavyStack: -10, heavyStackMin: 3, noAnalytics: 4 },
  people: { confirmedDm: 15, dm: 8, noDm: -10, ownerContact: 8, anyContact: 3, noContact: -15 },
  type: { broker: -10 },
  // Size claims on the lender's own site: >= bigBillions funded or a public company = big lender (C).
  scale: { bigBillions: 5, big: -20, largeBillions: 1, large: -5 },
  bigAds: 50, // >= this many ads in the Transparency Center = heavy advertiser
  liveAdsHeavy: 10, // >= this many live ads in the last 30 days = already markets heavily (grade C)
  thresholds: { A: 45, B: 15 },
  aMaxReviews: 50,
};

const has = (v) => v !== null && v !== undefined;
const usableEmail = (e) => e && ['verified', 'risky', 'catch_all'].includes(e.status);

function contactFacts(lender) {
  const c = lender.contacts || {};
  const ownerEmail = usableEmail(c.owner?.email) ? c.owner.email : null;
  const ownerPhone = c.owner?.phone || null;
  const bizPhones = (c.business?.phones || []).length;
  const bizEmails = (c.business?.emails || []).filter((e) => !e.status || !['invalid', 'guess'].includes(e.status)).length;
  const sitePhones = (lender.signals?.site?.phones || []).length;
  return { ownerEmail, ownerPhone, owner: Boolean(ownerEmail || ownerPhone), any: Boolean(ownerEmail || ownerPhone || bizPhones || bizEmails || sitePhones) };
}

/**
 * Pure: points, grade, reasons for a lender record.
 * Returns { grade, points, reasons: string[], caps: string[], facts }.
 */
export function computeScore(lender, W = WEIGHTS) {
  const s = lender.signals || {};
  const reasons = [];
  const caps = []; // reasons that force C
  const notA = []; // reasons that stop A
  let points = 0;
  const add = (p, why) => { if (!p) return; points += p; reasons.push(`${p > 0 ? '+' : ''}${p} ${why}`); };

  // --- hard exclusions ---
  if (lender.blocked) caps.push(`blocked: ${lender.blocked}`);
  if (['bank', 'credit_union', 'not_lender'].includes(lender.type)) caps.push(`type ${lender.type}`);

  // --- activity ---
  const loans = Number(lender.activity?.loans) || 0;
  const direct = lender.type === 'direct_lender' && (lender.typeEvidence?.confidence ?? 1) >= 0.6;
  if (loans > 0) add(W.activity.provenLoans, `active: ${loans} loans${lender.activity.period ? ` in ${lender.activity.period}` : ''}${lender.activity.source ? ` (${lender.activity.source})` : ''}`);
  else if (direct) add(W.activity.directLender, 'direct lender (site/qualify evidence)');
  else notA.push('lending activity not shown');
  // Recency (recorded loans): lending right now beats a lender whose last recorded loan is months old.
  const since = lender.activity?.daysSinceLastLoan;
  if ((lender.activity?.last90 ?? 0) > 0 || (since != null && since <= 90)) add(W.activity.recent90, `lending now: ${lender.activity.last90 ?? 'some'} loans in the last 90 days (last ${lender.activity.lastLoan})`);
  else if (since != null && since > W.activity.staleDays) { add(W.activity.stale, `no recorded loan in ${since} days (last ${lender.activity.lastLoan})`); notA.push('no recent recorded loans'); }
  if (lender.type === 'broker') { add(W.type.broker, 'broker, not a direct lender'); notA.push('broker'); }
  // Website found by search that doesn't read like a lender: owner and contacts may belong to a namesake
  // company (real case 2026-12-10: Catalyst Funding -> catalystlending.com). Never sell that as a lead.
  if ((lender.notes || []).some((n) => /may be a namesake/i.test(n))) caps.push('website may belong to a namesake company (check by hand)');

  // --- size claims on the site ---
  const scale = s.site?.scale;
  if (scale?.publicCompany || (scale?.fundedBillions ?? 0) >= W.scale.bigBillions) {
    const why = scale.publicCompany ? `public company / publicly traded backer ("${scale.publicQuote}")` : `$${scale.fundedBillions} billion funded ("${scale.fundedQuote}")`;
    add(W.scale.big, `big lender: ${why}`);
    caps.push('big lender (size claims on its site)');
  } else if ((scale?.fundedBillions ?? 0) >= W.scale.largeBillions) add(W.scale.large, `large volume: $${scale.fundedBillions} billion funded`);

  // --- Google Ads ---
  const ads = s.googleAds || {};
  if (ads.running === false) add(ads.recentlyRan ? W.ads.stoppedRecently : W.ads.notRunning, ads.recentlyRan ? `ran Google Ads before but none in the last 30 days (last ${ads.lastShown})` : 'not running Google Ads');
  else if (ads.running === true) {
    const live = has(ads.liveAds30d) ? `${ads.liveAds30dAtLeast ? 'at least ' : ''}${ads.liveAds30d} live in the last 30 days` : null;
    add(W.ads.running, `running Google Ads${has(ads.adCount) ? ` (${ads.adCount} ads${live ? `, ${live}` : ''})` : live ? ` (${live})` : ''}`);
    // Any live ads: at most B. 10+ live ads in the last 30 days: they already market heavily, C.
    notA.push('runs Google Ads');
    if ((ads.liveAds30d ?? 0) >= W.liveAdsHeavy) caps.push(`already markets heavily: ${ads.liveAds30dAtLeast ? 'at least ' : ''}${ads.liveAds30d} live Google ads in the last 30 days`);
  }
  else notA.push('Google Ads status unknown');

  // --- Google reviews ---
  const gbp = s.gbp;
  const reviews = gbp ? (gbp.reviews ?? 0) : null;
  if (!gbp && s.gbpChecked) add(W.reviews.noProfile, 'no matching Google Business Profile found');
  else if (has(reviews)) {
    if (reviews < 10) add(W.reviews.under10, `only ${reviews} Google reviews`);
    else if (reviews < W.aMaxReviews) add(W.reviews.under50, `${reviews} Google reviews (few)`);
    else if (reviews < 150) { add(W.reviews.under150, `${reviews} Google reviews`); notA.push(`${reviews} Google reviews`); }
    else { add(W.reviews.over150, `${reviews} Google reviews (strong reputation marketing)`); notA.push(`${reviews} Google reviews`); }
    if (gbp.rating && gbp.rating < 4 && reviews > 0) add(W.rating.lowRating, `Google rating ${gbp.rating}`);
  }

  // --- traffic ---
  const tier = s.traffic?.tier;
  if (tier && W.traffic[tier] !== undefined) add(W.traffic[tier], `traffic tier ${tier}`);

  // --- site ---
  const site = s.site || {};
  let weakSite = false;
  if (site.reachable === false) {
    const why = site.parked ? 'domain is parked / not a lender site' : 'website does not load';
    add(W.site.unreachable, why); caps.push(why);
  } else if (site.reachable == null) notA.push('website not checked (network error)');
  else if (site.reachable) {
    let sp = 0; const why = [];
    const push = (p, w) => { sp += p; why.push(w); };
    if (site.hasPhone === false) push(W.site.noPhone, 'no phone on site');
    if (site.builder) push(W.site.builder, `${site.platform} site`);
    if (site.copyrightYear && site.copyrightYear <= new Date().getFullYear() - 2) push(W.site.staleCopyright, `copyright ${site.copyrightYear}`);
    if (site.mobileViewport === false) push(W.site.noMobile, 'not mobile-ready');
    if (site.https === false) push(W.site.noSsl, 'no SSL');
    if (site.hasForm === false) push(W.site.noForm, 'no form');
    if ((site.issues || []).some((i) => /broken page|placeholder|thin|very little/.test(i))) push(W.site.thinOrBroken, 'thin/broken pages');
    sp = Math.min(sp, W.site.cap);
    weakSite = sp >= 5;
    if (sp) add(sp, `weak/basic website: ${why.join(', ')}`);
  }

  // --- marketing stack ---
  const t = s.tags;
  if (t && t.ids) {
    const stack = [t.metaPixel && 'Meta Pixel', t.linkedinInsight && 'LinkedIn Insight', ...(t.other || []).filter((o) => MARKETING_TOOLS.has(o))].filter(Boolean);
    if (stack.length >= W.marketing.heavyStackMin) add(W.marketing.heavyStack, `heavy marketing stack (${stack.join(', ')})`);
    const analytics = (t.other || []).some((o) => ['segment', 'hotjar', 'ms_clarity', 'hubspot', 'ua'].includes(o));
    if (!t.ga4 && !t.gtm && !(t.ids.ua || []).length && !analytics) add(W.marketing.noAnalytics, 'no analytics installed');
  }

  // --- heavy advertiser cap ---
  if (ads.running === true && ((ads.adCount ?? 0) >= W.bigAds || tier === 'high' || tier === 'medium' || (reviews ?? 0) >= 150)) caps.push('heavy marketing (Google Ads + big footprint)');
  if (tier === 'high' && ads.running !== false) caps.push('high traffic site');

  // --- under-marketed requirement for A ---
  if (!(weakSite || tier === 'none' || tier === 'low')) notA.push('site/traffic not weak');
  if ((reviews ?? 0) >= W.aMaxReviews) notA.push('too many reviews');

  // --- people / contact (only judged once those stages ran) ---
  const ran = lender.stages || {};
  const cf = contactFacts(lender);
  const dm = lender.decisionMaker;
  if (ran.people || dm) {
    if (dm?.confirmed) add(W.people.confirmedDm, `decision maker confirmed: ${dm.name}${dm.title ? `, ${dm.title}` : ''}`);
    else if (dm) add(W.people.dm, `decision maker (1 source): ${dm.name}${dm.title ? `, ${dm.title}` : ''}`);
    else { add(W.people.noDm, 'no decision maker found'); caps.push('no decision maker'); }
  } else notA.push('decision maker not checked yet');
  if (ran.contacts || cf.owner) {
    if (cf.owner) add(W.people.ownerContact, `owner reachable (${[cf.ownerEmail && `email ${cf.ownerEmail.status}`, cf.ownerPhone && 'phone'].filter(Boolean).join(', ')})`);
    else if (cf.any) { add(W.people.anyContact, 'business phone/email only'); }
    else { add(W.people.noContact, 'no usable contact'); caps.push('no contact'); }
  } else if (!cf.any) notA.push('no contact yet');
  if (!cf.any && site.reachable && !ran.contacts) notA.push('no phone/email seen');
  if (dm && !(cf.owner || cf.any)) notA.push('decision maker without usable contact');

  let grade;
  if (caps.length) grade = 'C';
  else if (points >= W.thresholds.A && !notA.length) grade = 'A';
  else if (points >= W.thresholds.B) grade = 'B';
  else grade = 'C';
  return { grade, points, reasons, caps, notA, facts: fitFacts(lender, { reviews, tier, weakSite }) };
}

// ---------- whyFit ----------

function fitFacts(lender, { reviews, tier }) {
  const s = lender.signals || {};
  const site = s.site || {};
  return {
    company: lender.company || lender.domain,
    location: [lender.hq?.city, lender.hq?.state].filter(Boolean).join(', ') || null,
    products: (lender.products || []).slice(0, 4),
    loans: lender.activity?.loans ? `${lender.activity.loans} loans${lender.activity.period ? ` in ${lender.activity.period}` : ''}` : null,
    googleAds: s.googleAds?.running === false ? (s.googleAds.recentlyRan ? `stopped Google Ads (last ad ${s.googleAds.lastShown})` : 'not running Google Ads') : s.googleAds?.running ? 'running Google Ads' : null,
    googleReviews: s.gbp ? `${reviews ?? 0} Google reviews${s.gbp.rating ? `, rating ${s.gbp.rating}` : ''}` : (s.gbpChecked ? 'no Google Business Profile found' : null),
    trafficTier: tier || null,
    site: site.reachable ? [site.builder && `${site.platform} site`, site.hasPhone === false && 'no phone number on the site', site.hasForm && !site.hasPhone && 'only a contact form',
      site.copyrightYear && site.copyrightYear <= new Date().getFullYear() - 2 && `copyright ${site.copyrightYear}`, site.mobileViewport === false && 'not mobile-friendly', site.https === false && 'no SSL'].filter(Boolean) : ['website did not load'],
    decisionMaker: lender.decisionMaker ? `${lender.decisionMaker.name}${lender.decisionMaker.title ? ` (${lender.decisionMaker.title})` : ''}` : null,
  };
}

/** Pure template fallback for whyFit. */
export function templateWhyFit(f, grade) {
  const name = f.company || 'This lender';
  if (grade === 'C') return null;
  const active = f.loans ? ` closed ${f.loans} and` : '';
  const ads = f.googleAds ? (f.googleAds.startsWith('not') ? `is ${f.googleAds}` : f.googleAds.startsWith('stopped') ? f.googleAds : null) : null;
  const n = f.googleReviews && /^\d+/.test(f.googleReviews) ? Number(f.googleReviews.match(/^\d+/)[0]) : null;
  let reviews = null;
  if (f.googleReviews?.startsWith('no')) reviews = 'has no Google Business Profile';
  else if (n === 0) reviews = 'has no Google reviews yet';
  else if (n != null && n < 50) reviews = `has only ${n} Google reviews`;
  const gaps = [ads, reviews,
    f.site?.length ? `has a basic website (${f.site.slice(0, 2).join(', ')})` : null, f.trafficTier && ['none', 'low'].includes(f.trafficTier) ? 'gets little web traffic' : null].filter(Boolean);
  if (!gaps.length) return `${name}${active ? ` has${active.replace(' and', '')}` : ' is an active lender'}, and better Google Ads, SEO and lead-gen could bring more borrower leads.`;
  const list = gaps.length > 1 ? `${gaps.slice(0, -1).join(', ')} and ${gaps[gaps.length - 1]}` : gaps[0];
  return `${name}${active} ${list}, so a managed Google Ads, SEO and lead-gen setup could bring them more borrower leads.`.replace(/\s+/g, ' ');
}

const llm = { disabled: null, calls: 0, inTokens: 0, outTokens: 0 };
export const llmUsage = () => ({ ...llm });

async function claudeWhyFit(f) {
  if (!config.anthropicKey || llm.disabled) return null;
  const key = crypto.createHash('sha1').update(`v2|${JSON.stringify(f)}`).digest('hex'); // bump v when the prompt changes
  const hit = (await paidCacheGet('claude-whyfit', key, 90)) ?? cacheGet('whyfit', key, 90);
  if (hit !== undefined && hit !== null) return hit;
  const allow = await allowSpend('claude');
  if (!allow.ok) return null;
  const prompt = `You help a sales rep who sells Google Ads, AI-SEO and lead-generation services to small private/hard-money lenders.
Write ONE sentence (max 35 words) the rep can say on a cold call explaining why this lender would benefit. The lender's customers are real-estate investors and borrowers looking for loans (never call them "lenders"). Use ONLY the facts below. Do not add any number, name, place or claim that is not in the facts. Plain English, no emojis, no quotes, no hype words.

Facts (JSON): ${JSON.stringify(f)}

Reply with the sentence only.`;
  try {
    const d = await httpJson('https://api.anthropic.com/v1/messages', {
      method: 'POST', timeoutMs: 45000,
      headers: { 'x-api-key': config.anthropicKey, 'anthropic-version': '2023-06-01' },
      body: { model: config.anthropicModel, max_tokens: 200, thinking: { type: 'disabled' }, output_config: { effort: 'low' }, messages: [{ role: 'user', content: prompt }] },
    });
    llm.calls += 1;
    llm.inTokens += d.usage?.input_tokens || 0;
    llm.outTokens += d.usage?.output_tokens || 0;
    const cost = claudeCost(d.usage);
    recordSpend('claude', { calls: 1, costUsd: cost });
    if (d.stop_reason === 'refusal') return null;
    const text = (d.content || []).filter((c) => c.type === 'text').map((c) => c.text).join(' ').replace(/\s+/g, ' ').trim().replace(/^["']|["']$/g, '');
    if (!text) return null;
    // Grounding guard: every number in the sentence must appear in the facts.
    const factStr = JSON.stringify(f);
    const nums = text.match(/\d[\d,.]*/g) || [];
    if (nums.some((n) => !factStr.includes(n.replace(/[.,]$/, '')))) return null;
    return paidCacheSet('claude-whyfit', key, text, cost);
  } catch (e) {
    if (/HTTP (400|401|403)/.test(e.message) && /credit|auth|key|permission|billing/i.test(e.message)) llm.disabled = 'auth/billing';
    return null;
  }
}

/**
 * scoreLender(lender, opts?) -> same lender with lender.score = { grade, points, reasons, whyFit, caps }.
 * opts: { llm?: boolean (default true), whyFit?: boolean (false = template sentence only; the pipeline's first score) }
 * Claude writes the sentence only for the grades set on the Paid APIs page (default A and B).
 */
import { trace, clearTrace, TOOLS } from './trace.js';
import { buildPitch } from './pitch.js';

export async function scoreLender(lender, opts = {}) {
  fillHq(lender); fillRecency(lender);
  const r = computeScore(lender, opts.weights || WEIGHTS);
  let whyFit = null; let whySource = null;
  if (r.grade !== 'C' && opts.llm !== false && opts.whyFit !== false && config.anthropicKey
    && whyFitGate(r.grade, (await getPaidSettings()).claude)) { whyFit = await claudeWhyFit(r.facts); whySource = whyFit ? 'claude' : null; }
  if (!whyFit) { whyFit = templateWhyFit(r.facts, r.grade); whySource = whyFit ? 'template' : null; }
  lender.score = { grade: r.grade, points: r.points, reasons: [...r.reasons, ...r.caps.map((c) => `C: ${c}`), ...(r.grade === 'B' && r.notA.length ? [`not A: ${r.notA.join('; ')}`] : [])], whyFit, whySource, caps: r.caps };
  lender.stages = { ...(lender.stages || {}), score: new Date().toISOString() };
  clearTrace(lender, 'score');
  trace(lender, { stage: 'score', field: 'grade', layer: 'Scoring rules (points)', tool: TOOLS.rules, result: 'found',
    detail: `grade ${r.grade}, ${r.points} points: ${[...r.reasons.slice(0, 6), ...r.caps.map((c) => `capped to C: ${c}`)].join('; ')}` });
  trace(lender, { stage: 'score', field: 'grade', layer: 'Why-they-fit sentence', tool: whySource === 'claude' ? TOOLS.claude : TOOLS.rules,
    result: whyFit ? 'found' : 'none', detail: whyFit ? `${whySource === 'claude' ? 'written by Claude' : 'template (Claude not used or unavailable)'}` : 'no sentence' });
  // Pitch for the rep: opener + numbered gaps, only from observed facts (see pitch.js).
  lender.pitch = buildPitch(lender);
  trace(lender, { stage: 'score', field: 'grade', layer: 'Pitch (opener + what to pitch)', tool: TOOLS.rules,
    result: lender.pitch.gaps.length ? 'found' : 'none',
    detail: lender.pitch.gaps.length ? `${lender.pitch.gaps.length} observed gap(s): ${lender.pitch.gaps.map((g) => `${g.fact} [${g.source}]`).join('; ')}` : 'no gap observed (site, ads, reviews, sitemap and llms.txt checks show nothing to pitch, or were not readable)' });
  return lender;
}
