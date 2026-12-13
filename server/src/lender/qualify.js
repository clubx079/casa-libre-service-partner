// qualifyLender(): read the lender's own site (home + loan-program pages), classify it as
// direct_lender | broker | bank | credit_union | not_lender | unknown, list its products, and block
// banks, credit unions and non-lenders. Keyword rules first; Claude Haiku only when they are unsure.
import * as cheerio from 'cheerio';
import { config } from '../config.js';
import { httpJson } from '../http.js';
import { pageText } from '../extract.js';
import { renderPage } from '../browser.js';
import { rootDomainOf } from './schema.js';
import { applyBlocklist, bankOrCreditUnionByName } from './blocklist.js';
import { createFetcher, jsonCacheGet, jsonCacheSet } from './sources/fetch.js';
import { allowSpend, claudeCost, paidCacheGet, paidCacheSet, recordSpend } from '../paid/index.js';
import { productsFromText } from './sources/products.js';
import { trace, clearTrace, TOOLS } from './trace.js';

const TYPES = ['direct_lender', 'broker', 'bank', 'credit_union', 'not_lender', 'unknown'];
const PRODUCTS = ['dscr', 'fix_flip', 'bridge', 'construction', 'hard_money', 'rental', 'commercial'];

// ---------- keyword rules ----------

const RULES = {
  direct: [
    [3, 'calls itself a direct lender', /\bdirect (?:private |hard[- ]money |portfolio |balance[- ]sheet |real estate |commercial |non-?qm |private money |bridge |investment property |rehab |dscr )*lender\b/i],
    [3, 'lends its own capital', /\bbalance[- ]sheet lender|we lend (?:our )?own (?:capital|money|funds)|(?:our|its) own (?:capital|funds|money)\b|in-house (?:underwriting|capital|servicing|funding|decision)|we(?: are|'re) the lender|we are not a broker|not a broker\b|portfolio lender|we fund (?:and service )?(?:our|all|every|your) (?:own )?loans|we (?:fund|close) (?:loans )?in(?:-| )house|direct (?:source of )?capital|direct to (?:the )?lender/i],
    [2, 'states its funded volume', /\b(?:funded|closed|originated|lent|deployed)\s+(?:over |more than |nearly |\+)?\$\s?[\d.,]+\s*(?:\+\s*)?(?:k|m|mm|million|b|billion)\b|\$\s?[\d.,]+\s*(?:m|mm|million|b|billion)\+?\s+(?:in\s+)?(?:loans|funded|originat|lent|capital deployed)/i],
    [2, 'describes itself as a private/hard-money lender', /\b(?:we are|we(?:'|’)re|is|as) (?:an? )?(?:[a-z-]+ ){0,3}(?:private|hard[- ]money|bridge|dscr|fix[- ]and[- ]flip|real estate) (?:money )?lender\b|\b(?:your|premier|leading|boutique|trusted|local) (?:[a-z’'-]+ ){0,2}(?:private|hard[- ]money|real estate|money) (?:money |real estate )?lender\b/i],
    [1, 'says it lends or originates the loans', /\bwe (?:lend (?:money|on|in|up to)|originate (?:and service )?(?:loans|our)|make (?:hard money |private )?loans)\b|\bloans we (?:originate|fund|make|service)\b/i],
    [1, 'has a broker program (lender accepting broker deals)', /\bpartner with (?:mortgage )?brokers|\bbroker (?:network|partners?)\b|\bbrokers? (?:are )?(?:welcome|protected|program|partners? program|portal)|broker[- ]friendly|we pay (?:brokers|referral fees)|\bbroker submissions?\b|wholesale lend|\bfor (?:mortgage )?brokers\b|\bbrokers (?:&|and) (?:affiliates|partners)\b|\bbroker referral|\baffiliate (?:partner )?program\b|\bmortgage brokers,? (?:placing|loan officers|real estate|and real|secure)/i],
    [1, 'licensed lender', /\bcalifornia finance lenders?\b|\bCFL (?:license|#|lic)|licensed (?:private )?lender\b|lender license/i],
  ],
  broker: [
    // Self-identification only: lenders very often address "Mortgage Brokers" as an audience (broker program).
    [3, 'calls itself a broker', /\b(?:we are|we're|is) (?:a |an )?(?:licensed |independent |full[- ]service |boutique |national |nationwide )*(?:mortgage |loan |commercial (?:mortgage |loan )?|hard money |private money )broker(?:age)?\b|\bmortgage brokerage (?:firm|company|business)\b|\b(?:licensed|independent) mortgage broker\b(?! (?:welcome|partners?|program))|\bloan broker(?:age)?\b|\bcommercial (?:mortgage|loan) brokerage\b|\bcapital advisory\b|\bdebt advisory\b|\bloan arranger\b|\bwe are not a (?:direct )?lender\b/i],
    [3, 'shops many lenders', /\bnetwork of (?:over |more than )?[\d,]*\+? ?(?:lenders|capital (?:sources|providers|partners)|banks|private lenders|funding sources)|access to (?:over |more than )?[\d,]+\+? (?:lenders|capital (?:sources|providers)|banks|investors|funding sources)|\bwe (?:shop|source|place) (?:your )?(?:loan|deal|financing)|\bcompare (?:loan )?(?:offers|lenders)\b|\bloan marketplace\b|\bmatch(?:ed|es)? (?:you )?with (?:a |the right |multiple )?lenders?|\bour (?:lending|funding) partners\b|\bpartner lenders\b|\bwe work with (?:over |more than )?[\d,]+\+? lenders|\bmultiple lenders\b|\b(?:dozens|hundreds) of lenders\b/i],
    [1, 'mentions brokering', /(?<!non-)\bbrokered\b|\bwe broker\b/i],
  ],
  consumer: /\bFHA\b|\bVA (?:loans?|home|mortgage)|\bUSDA\b|first[- ]time (?:home ?)?buyers?|reverse mortgage|\bjumbo loans?\b|\bconventional (?:loans?|mortgage)|refinance your home|mortgage rates? today|\bpre-?approv/gi,
  bank: /member fdic|fdic[- ]insured|\bonline banking\b|\bchecking accounts?\b|\bsavings accounts?\b|routing number|\bopen an account\b|\bdebit cards?\b|\bcertificates? of deposit\b|\bmobile banking\b|\brouting #|\batms? (?:&|and) branches\b/gi,
  cu: /credit union|\bncua\b|membership eligibility|share certificates?|share drafts?/gi,
  lending: /\bloans?\b|\blend(?:er|ing|s)?\b|\bfinanc(?:e|ing)\b|\bmortgages?\b|\bfunding\b/gi,
  investor: /real estate investors?|investment propert(?:y|ies)|\binvestors?\b|business[- ]purpose|non[- ]owner[- ]occupied|\bLTV\b|\bARV\b|\bLTC\b|\bborrowers?\b/gi,
  notLender: /homes? for sale|\bMLS\b|list your home|\brealtors?\b|real estate agents?\b|law firm|attorneys? at law|title insurance|escrow services|property management services|we buy houses|sell your (?:house|home) fast|cash for (?:houses|homes)|web design|seo services/gi,
  fundRaising: /accredited investors?|invest with us|passive income|fund offering|investor portal|target(?:ed)? returns?|preferred return/gi,
};

const distinctHits = (re, text) => new Set((String(text).match(re) || []).map((s) => s.toLowerCase())).size;
const allHits = (re, text) => (String(text).match(re) || []).length;

function snippet(text, re) {
  const m = String(text).match(new RegExp(re.source, re.flags.replace('g', '')));
  if (!m) return null;
  const i = Math.max(0, m.index - 50);
  return String(text).slice(i, m.index + m[0].length + 50).replace(/\s+/g, ' ').trim();
}

/**
 * Classify from page texts: [{ url, text }] -> { type, confidence, reasons, url, products, unsure, scores }.
 * Pure function (no network); `company` helps bank/CU naming rules.
 */
export function classifyTexts(pages, { company } = {}) {
  const all = pages.map((p) => p.text).join('\n');
  const reasons = [];
  const products = productsFromText(all).filter((p) => PRODUCTS.includes(p));
  const evidenceUrl = (re) => pages.find((p) => new RegExp(re.source, re.flags.replace('g', '')).test(p.text))?.url || pages[0]?.url || null;

  const byName = bankOrCreditUnionByName(company);
  const bank = distinctHits(RULES.bank, all);
  const cu = distinctHits(RULES.cu, all);
  // Banking-sense member wording (a bio line "serves on the board of X Credit Union" must not count).
  const members = distinctHits(/\bbecome a member\b|\bjoin (?:us|today|now)\b|\bmembership\b|\bmember[- ](?:owned|focused|benefits|services|discounts|eligibility)\b|\bour members\b|\bnew members\b/gi, all);
  if (byName === 'credit_union' || /federally insured by (?:the )?(?:ncua|national credit union)/i.test(all)
    || (cu >= 2 && /\bncua\b/i.test(all))
    || (allHits(/\bcredit union\b/gi, all) >= 2 && members >= 2 && !/\bunlike (?:banks|credit unions)|\bdirect (?:private |hard[- ]money )?lender\b/i.test(all))) {
    return { type: 'credit_union', confidence: byName ? 0.9 : cu >= 2 ? 0.8 : 0.7, reasons: [byName ? 'name says credit union' : `credit-union terms on site: ${snippet(all, RULES.cu)}`], url: evidenceUrl(RULES.cu), products, unsure: false };
  }
  if (byName === 'bank' || /member fdic/i.test(all) || bank >= 3) {
    return { type: 'bank', confidence: byName || /member fdic/i.test(all) ? 0.9 : 0.75, reasons: [byName ? 'name says bank' : `bank terms on site: ${snippet(all, RULES.bank) || bank}`], url: evidenceUrl(RULES.bank), products, unsure: false };
  }

  const lending = allHits(RULES.lending, all);
  const investor = distinctHits(RULES.investor, all);
  const consumer = distinctHits(RULES.consumer, all);
  const notLender = distinctHits(RULES.notLender, all);
  const fundRaising = distinctHits(RULES.fundRaising, all);
  const investorish = products.length > 0 || investor >= 2;

  if (all.length < 150) return { type: 'unknown', confidence: 0, reasons: ['too little text on the site'], url: pages[0]?.url || null, products, unsure: true };
  if (lending < 3) {
    return { type: 'not_lender', confidence: all.length > 1500 ? 0.6 : 0.4, reasons: [`almost no lending words on the site (${lending})`], url: pages[0]?.url || null, products, unsure: all.length <= 1500 };
  }
  if (notLender >= 2 && !investorish) {
    return { type: 'not_lender', confidence: 0.6, reasons: [`site is about other services: ${snippet(all, RULES.notLender)}`], url: evidenceUrl(RULES.notLender), products, unsure: true };
  }
  if (consumer >= 3 && !investorish) {
    return { type: 'not_lender', confidence: 0.6, reasons: ['retail home-mortgage company (FHA/VA/first-time buyers), no investor loan products'], url: evidenceUrl(RULES.consumer), products, unsure: true };
  }

  let D = 0; let B = 0; let bestUrl = null; let bestW = 0;
  for (const [w, why, re] of RULES.direct) {
    if (re.test(all)) { D += w; reasons.push(`direct: ${why} — "${snippet(all, re)}"`); if (w > bestW) { bestW = w; bestUrl = evidenceUrl(re); } }
  }
  for (const [w, why, re] of RULES.broker) {
    if (re.test(all)) { B += w; reasons.push(`broker: ${why} — "${snippet(all, re)}"`); if (w > bestW) { bestW = w; bestUrl = evidenceUrl(re); } }
  }
  // Fund-model private lenders: raise money from investors and lend it out ("Invest with us" + "Borrow from us").
  if (/\binvest(?:ing)? with us\b|\btrust deed invest|\binvestor (?:portal|login|opportunit)/i.test(all)
    && /\bborrow (?:from|with) us\b|\bfor borrowers\b|\bapply (?:for a loan|now)\b|\bget a (?:loan|quote|term sheet)\b/i.test(all)
    && !/\bnetwork of (?:[\d,]+\+? )?lenders\b/i.test(all)) {
    D += 2; reasons.push('direct: fund model — takes investor money and lends it (invest-with-us and borrow pages)');
  }
  if (consumer >= 3) { B += 1; reasons.push(`also retail mortgage terms (${consumer})`); }
  if (fundRaising >= 2 && D < 3) reasons.push(`raises money from investors (${fundRaising} terms)`);
  if (!investorish) reasons.push('no investor loan products named');

  let type = 'unknown'; let confidence = 0.3;
  if (D >= 3 && D >= B + 2) { type = 'direct_lender'; confidence = Math.min(0.95, 0.6 + 0.07 * (D - B)); }
  else if (B >= 3 && B >= D + 2) { type = 'broker'; confidence = Math.min(0.9, 0.6 + 0.07 * (B - D)); }
  else if (D > B) { type = 'direct_lender'; confidence = 0.45; }
  else if (B > D) { type = 'broker'; confidence = 0.45; }
  else if (investorish) { type = 'unknown'; confidence = 0.3; reasons.push('lends to investors but no direct/broker wording'); }
  if (!investorish && type === 'direct_lender') confidence = Math.min(confidence, 0.55);
  return { type, confidence: Math.round(confidence * 100) / 100, reasons: reasons.slice(0, 6), url: bestUrl || pages[0]?.url || null, products, unsure: confidence < 0.6, scores: { D, B, consumer, investor, lending } };
}

// ---------- site reading ----------

const LOAN_LINK = [
  [/\b(loan[- ]?programs?|programs?|products?|loans?|lending|financing|fix|flip|bridge|dscr|rental|construction|rehab|hard[- ]money|private[- ]money)\b/i, 10],
  [/\b(about|about[- ]us|who[- ]we[- ]are|our[- ]story|company|how[- ]it[- ]works|why[- ]us)\b/i, 8],
  [/\b(brokers?|wholesale|partners?|faq|terms)\b/i, 5],
];

export function pickLoanPages($, baseUrl, max = 3) {
  const base = new URL(baseUrl);
  const host = base.hostname.replace(/^www\./, '');
  const scored = new Map();
  $('a[href]').each((_, a) => {
    const href = $(a).attr('href');
    if (!href || /^(mailto|tel|javascript|#)/i.test(href)) return;
    let u; try { u = new URL(href, base); } catch { return; }
    if (!/^https?:$/.test(u.protocol) || u.hostname.replace(/^www\./, '') !== host) return;
    if (/\.(pdf|jpe?g|png|gif|svg|webp|zip|docx?|xlsx?)$/i.test(u.pathname) || u.pathname === '/' || u.pathname === base.pathname) return;
    if (/\b(apply|login|log-in|signin|sign-in|portal|account|privacy|terms-of|cookie|careers|blog\/|news\/|tag\/|category\/)/i.test(u.pathname)) return;
    u.hash = ''; u.search = '';
    const hay = (u.pathname + ' ' + $(a).text()).toLowerCase().replace(/[_/-]+/g, ' ');
    let score = 0;
    for (const [re, s] of LOAN_LINK) if (re.test(hay)) score = Math.max(score, s);
    if (!score) return;
    score -= u.pathname.split('/').filter(Boolean).length;
    const k = u.toString();
    if (!scored.has(k) || scored.get(k) < score) scored.set(k, score);
  });
  return [...scored.entries()].sort((a, b) => b[1] - a[1]).slice(0, max).map(([u]) => u);
}

let siteFetcher = null;
const getSiteFetcher = (log) => (siteFetcher ||= createFetcher({ namespace: 'lender-sites', minIntervalMs: 1000, ttlDays: 21, log, timeoutMs: 15000 }));

const visibleLen = (html) => pageText(html || '').length;

// Bot walls: the page is skipped (never solved or worked around).
const BOT_WALL = /attention required! \| cloudflare|access denied|checking your browser|are you a robot|sucuri website firewall|<title>just a moment\.\.\.<\/title>/i;

async function loadPage(url, { fetcher, render, log, info = {} }) {
  let page = await fetcher.get(url);
  if (page && BOT_WALL.test(page.html.slice(0, 20000))) { info.blocked = true; page = null; }
  if (render && !info.blocked && (!page || visibleLen(page.html) < 400)) {
    const cached = jsonCacheGet('lender-render', url, 21);
    if (cached) { info.rendered = true; return cached; }
    const r = await renderPage(url, 20000).catch((e) => { info.renderError = e.message.split('\n')[0]; log?.(`qualify: render failed for ${url}: ${info.renderError}`); return null; });
    if (r && BOT_WALL.test(String(r.html || '').slice(0, 20000))) { info.blocked = true; return page; }
    if (r && visibleLen(r.html) > (page ? visibleLen(page.html) : 0)) { info.rendered = true; jsonCacheSet('lender-render', url, r); return r; }
  }
  return page;
}

// "91+ Loans Funded as of December 2026", "we have funded over 1,200 loans", "500+ deals closed".
const CLAIM_RES = [
  /\b(\d{1,3}(?:,\d{3})+|\d{2,6})\s*\+?\s*(?:loans|deals|transactions|projects)\s+(?:funded|closed|originated|completed)\b/i,
  /\b(?:funded|closed|originated)\s+(?:over |more than |nearly |approximately |\+)?(\d{1,3}(?:,\d{3})+|\d{2,6})\s*\+?\s+(?:loans|deals|transactions|real estate loans|investor loans)\b/i,
];

/** Loan count the lender states on its own site -> { loans, text, url, asOf } | null (largest claim). */
export function siteLoanClaim(pages) {
  let best = null;
  for (const p of pages || []) {
    for (const re of CLAIM_RES) {
      const m = String(p.text || '').match(re);
      if (!m) continue;
      const loans = Number(m[1].replace(/,/g, ''));
      if (!(loans >= 10 && loans <= 50000)) continue;
      const tail = String(p.text).slice(m.index, m.index + m[0].length + 40);
      const asOf = (tail.match(/\bas of\s+((?:[A-Z][a-z]+\s+)?\d{4})/i) || [])[1] || null;
      if (!best || loans > best.loans) best = { loans, text: m[0].replace(/\s+/g, ' ').trim(), url: p.url, asOf };
    }
  }
  return best;
}

// Keep the start and the footer (FDIC / NCUA / NMLS lines live there).
const capText = (t) => (t.length > 9500 ? `${t.slice(0, 8000)} … ${t.slice(-1500)}` : t);

/** Fetch home + up to maxPages-1 loan/about pages -> [{ url, label, text }] (text capped). */
export async function readLenderSite(website, { fetcher: f, render = true, maxPages = 4, log, info = {} } = {}) {
  // info (optional, for the research trail): { blocked, rendered, renderError }
  const fetcher = f || getSiteFetcher(log);
  const home = await loadPage(website, { fetcher, render, log, info });
  if (!home) return [];
  const pages = [{ url: home.url || website, label: 'home', text: capText(pageText(home.html)), html: home.html }];
  const links = pickLoanPages(cheerio.load(home.html), home.url || website, maxPages - 1);
  for (const u of links) {
    const p = await loadPage(u, { fetcher, render: false, log });
    if (p) pages.push({ url: p.url || u, label: new URL(u).pathname, text: capText(pageText(p.html)) });
  }
  return pages;
}

// ---------- Claude Haiku (only when the rules are unsure) ----------

export const llmUsage = { calls: 0, cached: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, disabledReason: null };
const PRICE_IN = 0.10 / 1e6; // claude-haiku-5-5, prompts <= 100K tokens
const PRICE_OUT = 0.50 / 1e6;

const LLM_SCHEMA = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: TYPES },
    products: { type: 'array', items: { type: 'string', enum: PRODUCTS } },
    confidence: { type: 'number' },
    reasons: { type: 'array', items: { type: 'string' } },
  },
  required: ['type', 'products', 'confidence', 'reasons'],
  additionalProperties: false,
};

export function buildLlmPrompt(company, website, pages, maxChars = 6000) {
  const per = Math.max(800, Math.floor(maxChars / Math.max(1, pages.length)));
  const corpus = pages.map((p) => `### ${p.label} (${p.url})\n${p.text.slice(0, per)}`).join('\n\n').slice(0, maxChars);
  return `Classify this US company from its website text.
Company: ${company}
Website: ${website}

type:
- direct_lender: makes business-purpose real-estate loans with its own or its fund's money (private/hard money, DSCR, fix-and-flip, bridge, construction), even if it also takes deals from brokers
- broker: arranges loans funded by other lenders (mortgage broker, loan marketplace, capital/debt advisor)
- bank / credit_union: a bank or credit union
- not_lender: not a lender (agent, investor fund that only raises money, consultant, software, directory, wholesaler), or a retail home-mortgage company with no investor loans
- unknown: the text does not say
products: only loan products the text names. reasons: up to 3 short reasons quoting the text. confidence 0..1.
Reply with JSON only.

${corpus}`;
}

async function callClaude(prompt, { structured = true } = {}) {
  const body = {
    model: config.anthropicModel || 'claude-haiku-5-5',
    max_tokens: 600,
    thinking: { type: 'disabled' },
    output_config: structured ? { effort: 'low', format: { type: 'json_schema', schema: LLM_SCHEMA } } : { effort: 'low' },
    messages: [{ role: 'user', content: prompt }],
  };
  return httpJson('https://api.anthropic.com/v1/messages', {
    method: 'POST', body, timeoutMs: 45000,
    headers: { 'x-api-key': config.anthropicKey, 'anthropic-version': '2023-06-01' },
  });
}

/** Ask Claude Haiku; cached by domain. Returns { type, products, confidence, reasons } or null. */
export async function llmClassify({ company, website, pages, log }) {
  const domain = rootDomainOf(website) || company;
  const cached = (await paidCacheGet('claude-type', domain, 90)) ?? jsonCacheGet('lender-llm-type', domain, 90);
  if (cached) { llmUsage.cached++; return cached; }
  if (!config.anthropicKey || llmUsage.disabledReason) return null;
  const allow = await allowSpend('claude');
  if (!allow.ok) { log?.(`qualify: Claude not used: ${allow.reason}`); return null; }
  const prompt = buildLlmPrompt(company, website, pages);
  let d;
  try {
    d = await callClaude(prompt);
  } catch (e) {
    if (/HTTP 400/.test(e.message) && /output_config|format|schema|thinking|effort/i.test(e.message)) {
      try { d = await callClaude(prompt, { structured: false }); } catch (e2) { e = e2; }
    }
    if (!d) {
      if (/HTTP (401|403)|credit|billing/i.test(e.message)) llmUsage.disabledReason = e.message.replace(/sk-[\w-]+/g, '[key]').slice(0, 160);
      log?.(`qualify: Claude call failed: ${e.message.replace(/sk-[\w-]+/g, '[key]').slice(0, 160)}`);
      return null;
    }
  }
  llmUsage.calls++;
  llmUsage.inputTokens += d.usage?.input_tokens || 0;
  llmUsage.outputTokens += d.usage?.output_tokens || 0;
  llmUsage.costUsd = Math.round((llmUsage.inputTokens * PRICE_IN + llmUsage.outputTokens * PRICE_OUT) * 10000) / 10000;
  const cost = claudeCost(d.usage);
  recordSpend('claude', { calls: 1, costUsd: cost });
  if (d.stop_reason === 'refusal') return null;
  const text = (d.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  let json;
  try { json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); } catch { return null; }
  const out = {
    type: TYPES.includes(json.type) ? json.type : 'unknown',
    products: (json.products || []).filter((p) => PRODUCTS.includes(p)),
    confidence: Math.max(0, Math.min(1, Number(json.confidence) || 0)),
    reasons: (json.reasons || []).map(String).slice(0, 3),
  };
  jsonCacheSet('lender-llm-type', domain, out);
  await paidCacheSet('claude-type', domain, out, cost);
  return out;
}

// ---------- stage ----------

/** Largest recorded loan count (county recordings via sfranalytics / privatelenderlink), 0 when none. */
export function recordedLoans(lender) {
  const rows = [...(lender.activity?.byRegion || []), lender.activity].filter((a) => a && !a.selfReported && /sfranalytics|privatelenderlink/.test(a.source || ''));
  return rows.reduce((m, a) => Math.max(m, Number(a.loans) || 0), 0);
}

/**
 * qualifyLender(lender, { llm=true, render=true, maxPages=4, maxLlmCalls=Infinity, blockBrokers=true, fetcher, log })
 * Fills type, typeEvidence, products; sets blocked for bank / credit_union / not_lender (conf >= 0.6) and for
 * clear pure brokers (conf >= 0.8, no direct-lender wording), and re-applies the big-lender blocklist with the
 * final domain. Records every check in the research trail (lender.trace, stage 'qualify'). Returns the same record.
 */
export async function qualifyLender(lender, opts = {}) {
  const { llm = true, render = true, maxPages = 4, maxLlmCalls = Infinity, blockBrokers = true, log } = opts;
  const fetcher = opts.fetcher || getSiteFetcher(log);
  lender.notes ||= [];
  clearTrace(lender, 'qualify');
  const T = (field, layer, tool, result, detail, url) => trace(lender, { stage: 'qualify', field, layer, tool, result, detail, url });
  let pages = [];
  const SITE = 'Lender website (read)';
  if (lender.website) {
    const info = {};
    let err = null;
    pages = await readLenderSite(lender.website, { fetcher, render, maxPages, log, info }).catch((e) => { err = e.message; lender.notes.push(`qualify: ${e.message}`); return []; });
    const tool = info.rendered ? TOOLS.browser : TOOLS.fetch;
    if (!pages.length) lender.notes.push('qualify: website unreachable');
    if (pages.length) T('website', SITE, tool, 'confirmed', `${pages.length} page(s) read: ${pages.map((p) => p.label).join(', ')}`.slice(0, 300), pages[0].url);
    else if (info.blocked) T('website', SITE, tool, 'blocked', 'bot protection page (CAPTCHA / firewall); site skipped', lender.website);
    else T('website', SITE, tool, 'failed', err || info.renderError || 'unreachable (no page, robots.txt refusal or error)', lender.website);
  } else {
    lender.notes.push('qualify: no website; classified from directory text only');
    T('website', SITE, TOOLS.fetch, 'skipped', 'no website found in discovery');
  }
  // Directory descriptions are weaker evidence but better than nothing.
  const dirTexts = (lender.discovery?.descriptions || []).map((t, i) => ({ url: lender.discovery?.sourceProfiles?.[i] || null, label: 'directory', text: t }));
  let fromSite = pages.length > 0;
  let r = classifyTexts(fromSite ? pages : dirTexts, { company: lender.company });
  if (!fromSite && r.type !== 'bank' && r.type !== 'credit_union') {
    r.confidence = Math.min(r.confidence, 0.5);
    r.unsure = true;
    r.reasons = ['no site text; from directory description', ...r.reasons].slice(0, 6);
  }
  const RULES_LAYER = fromSite ? 'Qualify rules (site text)' : 'Qualify rules (directory text)';
  if (!fromSite && !dirTexts.length && r.type !== 'bank' && r.type !== 'credit_union') T('type', RULES_LAYER, TOOLS.rules, 'skipped', 'no site text and no directory description');
  else T('type', RULES_LAYER, TOOLS.rules, r.unsure ? 'none' : 'found', `${r.type} (${r.confidence})${r.unsure ? ', unsure' : ''}: ${r.reasons[0] || ''}`, r.url);
  let method = 'rules';
  const AI_LAYER = 'Claude type check';
  if (!r.unsure) T('type', AI_LAYER, TOOLS.claude, 'skipped', 'rules were sure');
  else if (!fromSite) T('type', AI_LAYER, TOOLS.claude, 'skipped', 'no site text to read');
  else if (!llm) T('type', AI_LAYER, TOOLS.claude, 'skipped', 'Claude turned off for this run');
  else if (llmUsage.calls >= maxLlmCalls) T('type', AI_LAYER, TOOLS.claude, 'skipped', `Claude call cap (${maxLlmCalls}) reached`);
  else if (!config.anthropicKey) T('type', AI_LAYER, TOOLS.claude, 'skipped', 'no Claude key configured');
  else {
    const ai = await llmClassify({ company: lender.company, website: lender.website, pages, log });
    if (ai && ai.type !== 'unknown') {
      method = 'claude';
      r = { type: ai.type, confidence: Math.round(Math.min(0.9, ai.confidence) * 100) / 100, reasons: [...ai.reasons.map((x) => `claude: ${x}`), ...r.reasons.slice(0, 2)], url: r.url, products: [...new Set([...r.products, ...ai.products])], scores: r.scores };
      T('type', AI_LAYER, TOOLS.claude, 'found', `${ai.type} (${r.confidence}): ${ai.reasons[0] || ''}`, lender.website);
    } else if (ai) T('type', AI_LAYER, TOOLS.claude, 'none', 'Claude could not tell from the text', lender.website);
    else T('type', AI_LAYER, TOOLS.claude, 'failed', llmUsage.disabledReason ? 'Claude unavailable' : 'Claude call failed or unreadable answer', lender.website);
  }
  // Recorded loans prove a lender of record. A site that reads as "not a lender" then is either a namesake found
  // by web search (drop the site: a blank beats a wrong value) or a site that says little about lending (keep).
  const recorded = recordedLoans(lender);
  let keepReason = null;
  if (fromSite && r.type === 'not_lender' && r.confidence >= 0.6 && recorded >= 3) {
    if (/^search/.test(lender.discovery?.websiteFrom || '')) {
      const wrong = lender.domain || lender.website;
      lender.notes.push(`qualify: website ${wrong} (found by web search) is not a lender but ${lender.company} has ${recorded} recorded loans: site rejected as a namesake`);
      T('website', 'Namesake check', TOOLS.rules, 'rejected', `${wrong} reads as not a lender (${r.reasons[0] || ''}) while the company has ${recorded} recorded loans; site dropped`.slice(0, 300), lender.website);
      lender.website = null; lender.domain = null;
      lender.discovery ||= {};
      lender.discovery.rejectedWebsite = wrong;
      r = { type: 'unknown', confidence: 0, reasons: [`website ${wrong} found by search was a namesake; no site text`], url: null, products: [], unsure: true };
      fromSite = false;
      pages = [];
    } else keepReason = `${recorded} recorded loans outweigh a site that says little about lending`;
  }
  // A lender directory listed it as a lender and the site just says little (few lending words): keep it, unblocked.
  const LENDER_DIRS = /^(aapl|flipperforce|privatelenderlink)$/;
  if (!keepReason && fromSite && r.type === 'not_lender' && /^almost no lending words/.test(r.reasons?.[0] || '')
    && !/^search/.test(lender.discovery?.websiteFrom || '') && (lender.discoveredFrom || []).some((d) => LENDER_DIRS.test(d.source))) {
    keepReason = 'listed as a lender by a lender directory; its site says little about lending';
  }
  // A website found by web search can belong to a namesake; say so when the site doesn't look like a private lender.
  if (fromSite && /^search/.test(lender.discovery?.websiteFrom || '')) {
    if (!(r.type === 'direct_lender' && r.confidence >= 0.6)) {
      lender.notes.push(`qualify: website ${lender.domain || lender.website} was found by web search and its text does not clearly show a private lender; it may be a namesake`);
      T('website', 'Namesake check', TOOLS.rules, 'none', `site found by web search does not clearly show a private lender (${r.type}); it may be a namesake`, lender.website);
    } else T('website', 'Namesake check', TOOLS.rules, 'confirmed', 'site found by web search reads as a direct private lender', lender.website);
  }
  lender.type = r.type;
  lender.typeEvidence = { confidence: r.confidence, reasons: r.reasons, url: r.url, method };
  lender.products = [...new Set([...(lender.products || []), ...(r.products || [])])];

  // Activity the lender states on its own site, only when no recorded count is known (a claim, marked as such).
  const ACT = 'Own website loan-count claim';
  if (!fromSite) T('activity', ACT, TOOLS.rules, 'skipped', 'no site text');
  else {
    const claim = siteLoanClaim(pages);
    if (!claim) T('activity', ACT, TOOLS.rules, 'none', 'no "N loans funded/closed" statement on the pages read', pages[0].url);
    else if (lender.activity?.loans != null) {
      lender.discovery ||= {};
      lender.discovery.siteClaim = claim;
      T('activity', ACT, TOOLS.rules, 'found', `site says "${claim.text}"${claim.asOf ? ` (as of ${claim.asOf})` : ''}; recorded count kept as headline`, claim.url);
    } else {
      lender.activity = { loans: claim.loans, period: claim.asOf ? `all time, as of ${claim.asOf} (self-reported)` : 'all time (self-reported on own site)', source: 'website', url: claim.url, scope: 'self-reported', selfReported: true, byRegion: [] };
      T('activity', ACT, TOOLS.rules, 'found', `site says "${claim.text}"${claim.asOf ? ` (as of ${claim.asOf})` : ''}; used as activity (self-reported)`, claim.url);
    }
  }

  const TYPE_RULE = 'Qualify type rule';
  if (!lender.blocked) {
    const pureBroker = blockBrokers && r.type === 'broker' && r.confidence >= 0.8 && (r.scores?.D ?? 0) < 2;
    if (r.type === 'bank' || r.type === 'credit_union') lender.blocked = r.type;
    else if (r.type === 'not_lender' && r.confidence >= 0.6 && !keepReason) lender.blocked = 'not_lender';
    else if (pureBroker) lender.blocked = 'broker';
    if (lender.blocked) {
      lender.notes.push(`qualify: blocked as ${lender.blocked} (${r.reasons[0] || ''})`.slice(0, 200));
      T('blocked', TYPE_RULE, TOOLS.rules, 'blocked', `${lender.blocked} (${r.confidence}): ${r.reasons[0] || ''}`, r.url);
    } else {
      T('blocked', TYPE_RULE, TOOLS.rules, 'none', `kept: type ${r.type} (${r.confidence})${r.type === 'broker' ? ' — broker not clear enough to block' : ''}${r.type === 'not_lender' ? (keepReason ? ` — ${keepReason}` : ' — not sure enough to block') : ''}`, r.url);
    }
  } else T('blocked', TYPE_RULE, TOOLS.rules, 'skipped', `already blocked as ${lender.blocked}`);
  applyBlocklist(lender, { size: false, traceStage: 'qualify' });
  lender.stages ||= {};
  lender.stages.qualify = new Date().toISOString();
  return lender;
}
