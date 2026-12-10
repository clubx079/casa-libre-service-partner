// Decision maker stage: website about/team pages, AAPL member listing, state registers (state from discovery's hq,
// else the Google profile / AAPL / site address), SEC Form D, LinkedIn search results, third-party mentions.
// A person becomes decisionMaker only with a leadership title; confirmed only when 2 independent sources
// (website / register / SEC / search / NMLS / Grok) name the same full name. A blank beats a wrong value.
import * as cheerio from 'cheerio';
import { companyNames } from '../../enrich/website.js';
import { webSearch } from '../../enrich/people.js';
import { memo } from './cache.js';
import { loadLenderSite } from './site.js';
import { findWebsitePeople } from './website.js';
import { findRegisterPeople } from './registers/index.js';
import { findSecPeople } from './sec.js';
import { searchLinkedIn, judgeProfileResults } from './linkedin.js';
import { findAaplListing } from './aapl.js';
import { findMentions } from './mentions.js';
import { lenderLocation } from './location.js';
import { cleanPersonName, isPersonName, leadershipRoleCount, leadershipTitle, sameFullName, splitFirstLast, tidyTitle } from './names.js';

// Source name -> independence family (kept in line with lender/schema.js sourceFamily()).
export function familyOf(source) {
  const s = String(source || '');
  if (/^website/.test(s)) return 'website';
  if (/^state_register/.test(s)) return 'register';
  if (/^sec/.test(s)) return 'sec';
  if (/^linkedin|^search/.test(s)) return 'search';
  if (/^nmls/.test(s)) return 'nmls';
  if (/^grok/.test(s)) return 'grok';
  if (/^aapl/.test(s)) return 'aapl';
  return s || 'unknown';
}
const LEGAL_FAMILIES = new Set(['register', 'sec', 'nmls']);
const NAME_PREF = ['website', 'search', 'grok', 'nmls', 'sec', 'register'];

/** Cached free web search (ddgs helper or a configured provider). Returns null when unavailable. */
export async function defaultSearch(query) {
  return memo('lender-search', query, async () => {
    const r = await webSearch(query);
    return Array.isArray(r) && r.length ? r : null;
  }, 14);
}

const CITY_RE = /\b([A-Z][a-zA-Z.'-]+(?:\s[A-Z][a-zA-Z.'-]+){0,2}),\s*(A[LKZR]|C[AOT]|D[EC]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[AT]|W[AIVY])\.?\s+\d{5}\b/g;

/** "Miami, FL 33150" style cities in a text, for register matching. */
export function citiesInText(text, state) {
  const out = new Set();
  for (const m of String(text || '').matchAll(CITY_RE)) {
    if (state && m[2] !== state) continue;
    const city = m[1].replace(/^(Suite|Ste|Floor|Unit)\b.*$/i, '').trim();
    if (city && city.split(' ').length <= 3 && !/^(Suite|Ste|Unit|Floor|Street|Avenue|Road|Blvd)$/i.test(city)) out.add(city);
  }
  return [...out];
}

/** 5-digit ZIPs after a state code ("Miami, FL 33150"). */
export function zipsInText(text, state) {
  const out = new Set();
  for (const m of String(text || '').matchAll(/\b([A-Z]{2})\.?\s+(\d{5})(?:-\d{4})?\b/g)) if (!state || m[1] === state) out.add(m[2]);
  return [...out];
}

/** Legal names from the site (copyright line, JSON-LD) such as "Acme Lending LLC". */
function legalNames(site) {
  if (!site?.home) return [];
  const $ = cheerio.load(site.home.html);
  return companyNames($, site.home.text).filter((n) => /\b(llc|inc|corp|company|lp|ltd)\b/i.test(n));
}

/** Add one piece of person evidence to lender.people (merging by strict full name). */
export function addPersonEvidence(lender, { name, title: rawTitle, source, url }) {
  const title = rawTitle ? tidyTitle(rawTitle) || null : rawTitle;
  const clean = cleanPersonName(name);
  if (!isPersonName(clean)) return null;
  lender.people = lender.people || [];
  let p = lender.people.find((x) => sameFullName(x.name, clean));
  if (!p) { p = { name: clean, title: title || null, sources: [] }; lender.people.push(p); }
  if (!p.sources.some((s) => s.source === source && s.url === url)) p.sources.push({ source, url: url || null, detail: title || null });
  return p;
}

function personView(p) {
  const fams = new Set(p.sources.map((s) => familyOf(s.source)));
  let best = null;
  for (const s of p.sources) {
    const lt = leadershipTitle(s.detail, { register: LEGAL_FAMILIES.has(familyOf(s.source)) });
    if (!lt) continue;
    const pref = NAME_PREF.indexOf(familyOf(s.source));
    if (!best || lt.rank > best.rank || (lt.rank === best.rank && pref < best.pref)) best = { ...lt, title: s.detail, pref };
  }
  return { fams, best };
}

/** Leaders worth a web check: the decision maker first, then other titled leaders (max 2), fewest families first. */
export function mentionTargets(lender) {
  const views = (lender.people || []).map((p) => ({ p, ...personView(p) })).filter((v) => v.best);
  const dm = lender.decisionMaker;
  views.sort((a, b) => (dm ? (sameFullName(b.p.name, dm.name) - sameFullName(a.p.name, dm.name)) : 0) || (a.fams.size - b.fams.size));
  return views.filter((v) => v.fams.size < 4).slice(0, dm ? 1 : 2).map((v) => v.p.name);
}

/**
 * Recompute decisionMaker + people titles from lender.people evidence (call again after adding Grok evidence).
 */
export function recomputeDecisionMaker(lender) {
  const views = (lender.people || []).map((p) => ({ p, ...personView(p) }));
  for (const { p, best } of views) {
    // Display name from the most human source; title = best leadership title, else the first title seen.
    const byPref = [...p.sources].sort((a, b) => NAME_PREF.indexOf(familyOf(a.source)) - NAME_PREF.indexOf(familyOf(b.source)));
    p.title = best?.title || byPref.find((s) => s.detail)?.detail || p.title || null;
  }
  // Search-only people (a LinkedIn result for "Capital Funding") may work at a namesake company, so anyone
  // the lender's own site, a register or a filing names outranks them, whatever the title.
  const leaders = views.filter((v) => v.best).map((v) => ({
    ...v, confirmed: v.fams.size >= 2, searchOnly: [...v.fams].every((f) => f === 'search'),
  }));
  leaders.sort((a, b) => (b.confirmed - a.confirmed) || (a.searchOnly - b.searchOnly) || (b.fams.size - a.fams.size)
    || (b.best.rank - a.best.rank) || (leadershipRoleCount(b.best.title) - leadershipRoleCount(a.best.title)));
  const top = leaders[0];
  if (!top) { lender.decisionMaker = null; return lender; }
  // Only search results, and they name different "owners": likely namesakes; a blank beats a wrong value.
  if (top.searchOnly && leaders.filter((l) => l.searchOnly).length > 1) { lender.decisionMaker = null; return lender; }
  // Several people tied on a generic title from one filing ("Executive Officer" x4): no way to tell who
  // runs the company, so leave it blank for the Grok check instead of picking one at random.
  // The same holds when web mentions confirm each of two equal "Principal"s: confirmation says they work
  // there, not which one owns it.
  const tied = leaders.filter((l) => l.confirmed === top.confirmed && l.fams.size === top.fams.size && l.best.rank === top.best.rank);
  const mentionOnly = (l) => l.confirmed && [...l.fams].filter((f) => f !== 'search').length < 2;
  if (tied.length > 1 && top.best.rank < 88 && (!top.confirmed || tied.every(mentionOnly))) { lender.decisionMaker = null; return lender; }
  const { firstName, lastName } = splitFirstLast(top.p.name);
  lender.decisionMaker = {
    name: top.p.name, firstName, lastName,
    title: top.best.title,
    sources: top.p.sources.map((s) => ({ source: s.source, url: s.url, detail: s.detail, ...(s.quote ? { quote: s.quote } : {}) })),
    confirmed: top.confirmed,
  };
  return lender;
}

/**
 * Find the lender's decision maker.
 * opts: { fetch, fetchJson, search, llm, render, offline, site, skip: { website, register, sec, linkedin, aapl, mentions } }
 */
export async function findDecisionMaker(lender, opts = {}) {
  lender.notes = lender.notes || [];
  lender.people = lender.people || [];
  lender.linkedin = lender.linkedin || { company: null, owner: null };
  const skip = opts.skip || {};
  const search = opts.search === undefined ? defaultSearch : opts.search;
  const note = (msg) => { if (!lender.notes.includes(`people: ${msg}`)) lender.notes.push(`people: ${msg}`); };
  // A re-run replaces what this stage collected before (stale titles/names from older extractor versions),
  // but keeps evidence from other stages (Grok answers) and from sources skipped this time.
  const redo = (src) => (/^website/.test(src) && !skip.website) || (/^state_register/.test(src) && !skip.register)
    || (/^sec/.test(src) && !skip.sec) || (/^linkedin/.test(src) && !skip.linkedin) || /^nmls/.test(src)
    || (/^(search_mention|state_register_search)$/.test(src) && !skip.mentions && !skip.linkedin);
  lender.people = lender.people
    .map((p) => ({ ...p, sources: (p.sources || []).filter((s) => !redo(s.source)) }))
    .filter((p) => p.sources.length);

  // 1. Website about/team pages.
  const site = opts.site || (skip.website ? null : await loadLenderSite(lender, opts).catch((e) => ({ error: e.message, team: [], all: [] })));
  let web = { people: [], notes: [] };
  if (site && !skip.website) {
    web = await findWebsitePeople(lender, { ...opts, site }).catch((e) => ({ people: [], notes: [`website: ${e.message}`] }));
    for (const p of web.people) addPersonEvidence(lender, { name: p.name, title: p.title, source: 'website', url: p.url });
    web.notes?.forEach(note);
    if (site.home && !site.team.length) note('website: no about/team page found');
  }

  // 1b. AAPL member listing (discovery stored its URL): member name, address, phone.
  const aapl = skip.aapl ? null : await findAaplListing(lender, opts).catch(() => null);
  if (aapl?.member) addPersonEvidence(lender, { name: aapl.member, title: null, source: 'aapl', url: aapl.url });

  // Where the lender is: discovery's hq, else the Google profile / AAPL / site address (for the register).
  const loc = lenderLocation(lender, { site, aapl });
  if (loc && loc.source !== 'hq') lender.hqFound = loc;
  const state = loc?.state || null;

  // 2. State register + SEC Form D (independent of each other).
  const aliases = legalNames(site);
  const cities = [...new Set([loc?.city, ...(site?.all || []).filter((p) => p.kind !== 'team').flatMap((p) => citiesInText(p.text, state))].filter(Boolean))].slice(0, 3);
  const zips = [...new Set([loc?.zip, ...(site?.all || []).filter((p) => p.kind !== 'team').flatMap((p) => zipsInText(p.text, state))].filter(Boolean))].slice(0, 4);
  const [reg, sec] = await Promise.all([
    skip.register ? null : findRegisterPeople(lender, { names: aliases, cities, zips, state, search, fetch: opts.fetch, fetchJson: opts.fetchJson, offline: opts.offline }).catch((e) => ({ people: [], notes: [`register: ${e.message}`] })),
    skip.sec ? null : findSecPeople(lender, { names: aliases, fetch: opts.fetch, offline: opts.offline }).catch((e) => ({ people: [], notes: [`sec: ${e.message}`] })),
  ]);
  for (const p of reg?.people || []) addPersonEvidence(lender, { name: p.name, title: p.title, source: `state_register_${String(p.state).toLowerCase()}`, url: p.url });
  for (const p of sec?.people || []) addPersonEvidence(lender, { name: p.name, title: p.title, source: 'sec_form_d', url: p.url });
  reg?.notes?.forEach(note); sec?.notes?.forEach(note);

  // 3. NMLS people, if discovery (builder A) attached them: lender.nmls = { url, people|contacts: [{ name, title }] }.
  for (const p of lender.nmls?.people || lender.nmls?.contacts || []) {
    if (p?.name) addPersonEvidence(lender, { name: p.name, title: p.title || null, source: 'nmls', url: p.url || lender.nmls.url || null });
  }

  // 4. LinkedIn search results, seeded with the leaders found so far.
  recomputeDecisionMaker(lender);
  const known = lender.people.filter((p) => personView(p).best).map((p) => p.name).slice(0, 2);
  let li = null;
  if (!skip.linkedin && search) {
    li = await searchLinkedIn(lender, { search, aliases, knownNames: known }).catch((e) => ({ people: [], company: null, notes: [`linkedin: ${e.message}`] }));
    for (const m of li.people) addPersonEvidence(lender, { name: m.name, title: m.title, source: 'linkedin_search', url: m.url });
    li.notes?.forEach(note);
    if (li.company && !lender.linkedin.company) lender.linkedin.company = { url: li.company.url, confidence: 'likely', source: 'search' };
  }
  recomputeDecisionMaker(lender);

  // 4b. Third-party pages (press, podcasts, interviews, register mirrors) naming a known leader with the
  // company: a confirmation from another family, never a new person or title. Their LinkedIn results count
  // as a LinkedIn search result for the owner profile.
  if (!skip.mentions && !skip.linkedin && search) {
    const targets = mentionTargets(lender);
    if (targets.length) {
      const m = await findMentions(lender, { search, names: targets, aliases }).catch((e) => ({ mentions: [], linkedinResults: [], emails: [], notes: [`mentions: ${e.message}`] }));
      for (const x of m.mentions) {
        const p = lender.people.find((q) => sameFullName(q.name, x.name));
        if (p && !p.sources.some((s) => s.source === x.source && s.url === x.url)) p.sources.push({ source: x.source, url: x.url, detail: null, quote: x.quote });
      }
      if (m.linkedinResults.length) {
        li = li || { people: [], company: null, notes: [] };
        const known = lender.people.filter((p) => personView(p).best).map((p) => p.name);
        for (const r of judgeProfileResults(m.linkedinResults, { aliases: [...new Set([lender.company, ...aliases].filter(Boolean))], domain: lender.domain, knownNames: known })) {
          if (!r.known) continue; // only confirms people we already have
          // Near-identical to the LinkedIn query for the same name, so it is not a "second search" for a
          // profile we already have; it only fills in a profile the site: query missed (throttled / no URL).
          if (li.people.some((p) => p.url === r.url)) continue;
          li.people.push({ ...r, hits: 1 });
          // Title left out: a name-only query brings headlines like "Owner at <other business> ... Founder of X".
          addPersonEvidence(lender, { name: r.name, title: null, source: 'linkedin_search', url: r.url });
        }
      }
      m.notes?.forEach(note);
      lender.mentions = { checkedAt: new Date().toISOString(), names: targets, hits: m.mentions.map(({ name, url, source, quote }) => ({ name, url, source, quote })), emails: m.emails };
      recomputeDecisionMaker(lender);
    }
  }

  // 5. Owner LinkedIn: linked from the lender's own site = confirmed; search match per ENGINE.md rules.
  const dm = lender.decisionMaker;
  if (dm) {
    const fromSite = web.people.find((p) => p.linkedin && sameFullName(p.name, dm.name));
    const fromSearch = li?.people.find((p) => sameFullName(p.name, dm.name));
    if (fromSite) lender.linkedin.owner = { url: fromSite.linkedin, confidence: 'confirmed', source: 'website' };
    else if (fromSearch) {
      const confirmed = dm.confirmed && fromSearch.hits >= 2;
      lender.linkedin.owner = { url: fromSearch.url, confidence: confirmed ? 'confirmed' : 'likely', source: 'search' };
    }
  }
  lender.stages = lender.stages || {};
  lender.stages.people = new Date().toISOString();
  return lender;
}

/**
 * What still needs a second opinion (for the Grok bot, builder D).
 * Returns [{ field, question, current, sources }].
 */
export function pendingConfirmations(lender) {
  const out = [];
  const who = `${lender.company || lender.domain}${lender.domain ? ` (${lender.domain})` : ''}${lender.hq?.city ? `, ${lender.hq.city}, ${lender.hq.state || ''}` : ''}`;
  const dm = lender.decisionMaker;
  if (!dm) {
    out.push({ field: 'decisionMaker', question: `Who is the owner, founder or CEO of ${who}? Give full name, title and a source URL.`, current: null, sources: [] });
  } else if (!dm.confirmed) {
    out.push({ field: 'decisionMaker', question: `Is ${dm.name} the ${dm.title} of ${who}? If not, who owns or runs it? Give a source URL.`, current: { name: dm.name, title: dm.title }, sources: dm.sources });
  }
  const li = lender.linkedin?.owner;
  if (dm && (!li || li.confidence !== 'confirmed')) {
    out.push({ field: 'linkedin.owner', question: `What is the LinkedIn profile URL of ${dm.name}, ${dm.title} at ${who}?`, current: li || null, sources: li ? [{ source: li.source, url: li.url }] : [] });
  }
  const email = lender.contacts?.owner?.email;
  if (dm && (!email || !['verified'].includes(email.status))) {
    out.push({ field: 'contacts.owner.email', question: `What email address does ${dm.name} of ${who} publish or use? Give the page where it appears.`, current: email || null, sources: email?.url ? [{ source: email.source, url: email.url }] : [] });
  }
  if (dm && !lender.contacts?.owner?.phone) {
    out.push({ field: 'contacts.owner.phone', question: `What is the direct phone number of ${dm.name} at ${who}? Give the page where it appears.`, current: null, sources: [] });
  }
  if (!lender.linkedin?.company || lender.linkedin.company.confidence !== 'confirmed') {
    out.push({ field: 'linkedin.company', question: `What is the LinkedIn company page of ${who}?`, current: lender.linkedin?.company || null, sources: [] });
  }
  return out;
}
