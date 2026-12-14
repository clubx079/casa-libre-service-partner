// Decision maker stage: website about/team pages, AAPL member listing, state registers (state from discovery's hq,
// else the Google profile / AAPL / site address), SEC Form D, LinkedIn search results, third-party mentions.
// A person becomes decisionMaker only with a leadership title; confirmed only when 2 independent sources
// (website / register / SEC / search / NMLS / Grok) name the same full name. A blank beats a wrong value.
import * as cheerio from 'cheerio';
import { companyNames } from '../../enrich/website.js';
import { companyMatch, domainLabelOf } from '../../enrich/linkedin.js';
import { webSearch } from '../../enrich/people.js';
import { memo } from './cache.js';
import { loadLenderSite } from './site.js';
import { findWebsitePeople } from './website.js';
import { findRegisterPeople } from './registers/index.js';
import { findSecPeople, confirmSecPeople } from './sec.js';
import { searchLinkedIn, judgeProfileResults } from './linkedin.js';
import { findAaplListing, aaplListingUrls } from './aapl.js';
import { findMentions } from './mentions.js';
import { lenderLocation } from './location.js';
import { cleanPersonName, companyVariants, isPersonName, langOfCountry, leadershipRoleCount, leadershipTitle, sameFullName, splitFirstLast, tidyTitle } from './names.js';
import { trace, clearTrace, TOOLS } from '../trace.js';
import { MANUAL_SOURCE, isUsRecord, lenderCountry, usOnlyReason } from '../schema.js';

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
  // Hand research lists (hamza_manual_*, imports): mostly read from the same pages we read, so they name a person
  // but never count as an independent confirmation.
  if (MANUAL_SOURCE.test(s)) return 'manual';
  return s || 'unknown';
}
/** Families that count towards "confirmed" (2+ needed): every family but hand research. */
export const confirmingFamilies = (fams) => [...fams].filter((f) => f !== 'manual');
const LEGAL_FAMILIES = new Set(['register', 'sec', 'nmls']);
/** Lender directories and investor-club lists (aapl, reiclub, hardmoneyhome, ...): they name a contact person. */
const NOT_DIRECTORY = new Set(['website', 'register', 'sec', 'search', 'nmls', 'grok', 'manual', 'unknown']);
export const isDirectoryFamily = (f) => !NOT_DIRECTORY.has(f);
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

/**
 * "CEO & Co-Founder of Luster" on the lender's advisors page: a leadership title at ANOTHER company.
 * True when the title ends in "of/at <Capitalised name>" that is not the lender. Exported for tests.
 */
export function titleAtOtherCompany(title, lender) {
  const m = String(title || '').match(/\b(?:of|at|@|en|de|del|da|do)\s+((?:the\s+|la\s+|el\s+)?[A-Z0-9ÁÉÍÓÚÑ][^,;|()]{1,60})$/);
  if (!m || /^(the|la|el)\s/i.test(m[1])) return false;
  const aliases = [...companyVariants(lender?.company), lender?.domain].filter(Boolean);
  return companyMatch(m[1], aliases, domainLabelOf(lender?.domain)) < 0.9;
}

/** Language of the record's website (es / pt / en), from its country (or lender.lang when set). */
export const recordLang = (lender) => lender?.lang || langOfCountry(lenderCountry(lender));

function personView(p, lender = null) {
  const fams = new Set(p.sources.map((s) => familyOf(s.source)));
  const lang = lender ? recordLang(lender) : 'en';
  let best = null;
  for (const s of p.sources) {
    const lt = leadershipTitle(s.detail, { register: LEGAL_FAMILIES.has(familyOf(s.source)), lang });
    // (Filings say "Managing Member of <the manager LLC>": that is still the lender's boss, so legal sources are exempt.)
    if (!lt || (lender && !LEGAL_FAMILIES.has(familyOf(s.source)) && titleAtOtherCompany(s.detail, lender))) continue;
    const pref = NAME_PREF.indexOf(familyOf(s.source));
    if (!best || lt.rank > best.rank || (lt.rank === best.rank && pref < best.pref)) best = { ...lt, title: s.detail, pref };
  }
  return { fams, best };
}

/** Leaders worth a web check: the decision maker first, then other titled leaders (max 2), fewest families first. */
export function mentionTargets(lender) {
  const views = (lender.people || []).map((p) => ({ p, ...personView(p, lender) })).filter((v) => v.best);
  const dm = lender.decisionMaker;
  views.sort((a, b) => (dm ? (sameFullName(b.p.name, dm.name) - sameFullName(a.p.name, dm.name)) : 0) || (a.fams.size - b.fams.size));
  return views.filter((v) => v.fams.size < 4).slice(0, dm ? 1 : 2).map((v) => v.p.name);
}

/**
 * Pick the decision maker from lender.people evidence. Returns { dm, why, leaders } without changing the record
 * (why = the reason when nobody is picked).
 */
export function chooseDecisionMaker(lender) {
  const views = (lender.people || []).map((p) => ({ p, ...personView(p, lender) }));
  for (const { p, best } of views) {
    // Display name from the most human source; title = best leadership title, else the first title seen.
    const byPref = [...p.sources].sort((a, b) => NAME_PREF.indexOf(familyOf(a.source)) - NAME_PREF.indexOf(familyOf(b.source)));
    p.title = best?.title || byPref.find((s) => s.detail)?.detail || p.title || null;
  }
  // Search-only people (a LinkedIn result for "Capital Funding") may work at a namesake company, so anyone
  // the lender's own site, a register or a filing names outranks them, whatever the title.
  const leaders = views.filter((v) => v.best).map((v) => ({
    ...v, confirmed: confirmingFamilies(v.fams).length >= 2, searchOnly: [...v.fams].every((f) => f === 'search'),
  }));
  leaders.sort((a, b) => (b.confirmed - a.confirmed) || (a.searchOnly - b.searchOnly) || (b.fams.size - a.fams.size)
    || (b.best.rank - a.best.rank) || (leadershipRoleCount(b.best.title) - leadershipRoleCount(a.best.title)));
  const top = leaders[0];
  if (!top) {
    // Nobody has a leadership title anywhere. One person that a lender directory lists as the business contact
    // AND the lender's own site names is the person to write to: kept as "Main contact", never as owner.
    const contacts = views.filter((v) => v.fams.has('website') && [...v.fams].some(isDirectoryFamily));
    if (contacts.length === 1) {
      const c = contacts[0].p;
      const { firstName, lastName } = splitFirstLast(c.name);
      const dirs = [...new Set(c.sources.filter((s) => isDirectoryFamily(familyOf(s.source))).map((s) => s.source))];
      return {
        leaders,
        why: null,
        dm: {
          name: c.name, firstName, lastName,
          title: 'Main contact',
          role: 'main contact',
          basis: `no leadership title found; named as the contact on ${dirs.join(', ')} and on the lender's website`,
          sources: c.sources.map((s) => ({ source: s.source, url: s.url, detail: s.detail, ...(s.quote ? { quote: s.quote } : {}) })),
          confirmed: false,
        },
      };
    }
    const n = (lender.people || []).length;
    return { dm: null, leaders, why: n ? `${n} people found, none with an owner / founder / CEO / president / ${recordLang(lender) === 'en' ? 'principal' : 'general manager'} title${contacts.length > 1 ? `; ${contacts.length} directory contacts also on the site, no way to tell which one to write to` : ''}` : 'nobody found' };
  }
  // Only search results, and they name different "owners": likely namesakes; a blank beats a wrong value.
  if (top.searchOnly && leaders.filter((l) => l.searchOnly).length > 1) {
    return { dm: null, leaders, why: `only web-search results, naming different people (${leaders.filter((l) => l.searchOnly).map((l) => l.p.name).slice(0, 3).join(', ')}): likely namesakes` };
  }
  // Several people tied on a generic title from one filing ("Executive Officer" x4): no way to tell who
  // runs the company, so leave it blank for the Grok check instead of picking one at random.
  // The same holds when web mentions confirm each of two equal "Principal"s: confirmation says they work
  // there, not which one owns it.
  const tied = leaders.filter((l) => l.confirmed === top.confirmed && l.fams.size === top.fams.size && l.best.rank === top.best.rank);
  const mentionOnly = (l) => l.confirmed && [...l.fams].filter((f) => f !== 'search').length < 2;
  if (tied.length > 1 && top.best.rank < 88 && (!top.confirmed || tied.every(mentionOnly))) {
    return { dm: null, leaders, why: `tie: ${tied.map((l) => `${l.p.name} (${l.best.title})`).slice(0, 3).join(', ')} have equal titles and evidence; no way to tell who owns it` };
  }
  // Two co-equal partners named by the same site AND the same register/filing with the same title: an extra
  // web-search hit for one of them (a LinkedIn profile, a podcast) says nothing about who owns the company.
  const legal = (l) => [...l.fams].filter((f) => f !== 'search').sort().join('+');
  const coEqual = leaders.filter((l) => l.confirmed === top.confirmed && l.best.rank === top.best.rank && legal(l) === legal(top));
  if (coEqual.length > 1 && top.best.rank < 88 && legal(top).includes('+')) {
    return { dm: null, leaders, why: `tie: ${coEqual.map((l) => `${l.p.name} (${l.best.title})`).slice(0, 3).join(', ')} are named alike by the same sources (${legal(top).replace(/\+/g, ', ')}); no way to tell who owns it` };
  }
  const { firstName, lastName } = splitFirstLast(top.p.name);
  return {
    leaders,
    why: null,
    dm: {
      name: top.p.name, firstName, lastName,
      title: top.best.title,
      sources: top.p.sources.map((s) => ({ source: s.source, url: s.url, detail: s.detail, ...(s.quote ? { quote: s.quote } : {}) })),
      confirmed: top.confirmed,
    },
  };
}

/**
 * Recompute decisionMaker + people titles from lender.people evidence (call again after adding Grok evidence).
 */
export function recomputeDecisionMaker(lender) {
  lender.decisionMaker = chooseDecisionMaker(lender).dm;
  return lender;
}

const T = (lender, field, layer, tool, result, detail, url) => trace(lender, { stage: 'people', field, layer, tool, result, detail, url });
const short = (list, n = 4) => (list.length > n ? `${list.slice(0, n).join(', ')} +${list.length - n} more` : list.join(', '));

/**
 * Find the lender's decision maker.
 * opts: { fetch, fetchJson, search, llm, render, offline, site, skip: { website, register, sec, linkedin, aapl, mentions } }
 * Every layer leaves one research-trail event (lender.trace, field 'owner' / 'owner_linkedin').
 */
export async function findDecisionMaker(lender, opts = {}) {
  lender.notes = lender.notes || [];
  lender.people = lender.people || [];
  lender.linkedin = lender.linkedin || { company: null, owner: null };
  clearTrace(lender, 'people');
  // Businesses outside the US: state registers, SEC filings and the AAPL directory only know US companies.
  const us = isUsRecord(lender);
  const usOnly = usOnlyReason(lender);
  const skip = us ? (opts.skip || {}) : { ...(opts.skip || {}), register: true, sec: true, aapl: true };
  const offWhy = (usSource) => (usSource && !us ? usOnly : 'turned off for this run');
  const siteWord = lender.kind === 'business' ? 'Business' : 'Lender';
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
  const kept = lender.people.filter((p) => p.sources.length).map((p) => p.name);
  if (kept.length) T(lender, 'owner', 'Earlier evidence (other stages, e.g. Grok)', TOOLS.rules, 'found', `kept from before: ${short(kept)}`);

  // 1. Website about/team pages.
  const site = opts.site || (skip.website ? null : await loadLenderSite(lender, opts).catch((e) => ({ error: e.message, team: [], all: [] })));
  let web = { people: [], notes: [], pages: [], statements: [], jsonLd: [] };
  const SITE = `${siteWord} site about / team pages`;
  if (skip.website) T(lender, 'owner', SITE, TOOLS.fetch, 'skipped', 'website step turned off for this run');
  else if (!site?.home) T(lender, 'owner', SITE, TOOLS.fetch, site?.blocked ? 'blocked' : 'failed', site?.error || 'website not loaded', lender.website || null);
  if (site && !skip.website) {
    web = await findWebsitePeople(lender, { ...opts, site, aliases: companyVariants(lender.company).slice(1) }).catch((e) => ({ people: [], notes: [`website: ${e.message}`], pages: [], statements: [], jsonLd: [] }));
    for (const p of web.people) addPersonEvidence(lender, { name: p.name, title: p.title, source: 'website', url: p.url });
    web.notes?.forEach(note);
    if (site.home && !site.team.length) note('website: no about/team page found');
    if (site.home) {
      if (web.jsonLd?.length) T(lender, 'owner', `${siteWord} site structured data (JSON-LD)`, TOOLS.fetch, 'found', short(web.jsonLd), site.home.url);
      if (!site.team.length) T(lender, 'owner', SITE, TOOLS.fetch, 'none', 'no about / team / leadership page found (menu, sitemap.xml, common paths)', site.home.url);
      for (const pg of web.pages || []) {
        const fromMap = (site.fromSitemap || []).some((u) => u.replace(/\/$/, '') === pg.url.replace(/\/$/, ''));
        const where = fromMap ? ' (page found in sitemap.xml)' : '';
        if (pg.leaders) T(lender, 'owner', SITE, TOOLS.fetch, 'found', `${short(pg.people)}${where}`, pg.url);
        else T(lender, 'owner', SITE, TOOLS.fetch, 'none', `${pg.people?.length ? `${short(pg.people)}: no leadership title` : 'no named people with titles'}${where}`, pg.url);
        if (pg.llm === 'checked') {
          if (pg.dropped.length) T(lender, 'owner', 'Claude check of team page text', TOOLS.claude, 'rejected', `not staff of the lender per the page (testimonial / client / other company): ${short(pg.dropped)}`, pg.url);
          else T(lender, 'owner', 'Claude check of team page text', TOOLS.claude, pg.llmOnly.length ? 'found' : 'none', pg.llmOnly.length ? `also named (grounded quote): ${short(pg.llmOnly)}` : 'agrees with the page reading', pg.url);
        } else if (pg.llm === 'unavailable') T(lender, 'owner', 'Claude check of team page text', TOOLS.claude, 'skipped', 'Claude off or unavailable; page heuristics only', pg.url);
      }
      const st = web.statements || [];
      if (st.length) for (const x of st.slice(0, 3)) T(lender, 'owner', `${siteWord} site statements ("Name, CEO of Company")`, TOOLS.fetch, 'found', `${x.name} (${x.title}): "${x.quote}"`, x.url);
      else T(lender, 'owner', `${siteWord} site statements ("Name, CEO of Company")`, TOOLS.fetch, 'none', `no sentence tying a person to a leadership role at the company on ${site.all.length} own page(s)`, site.home.url);
    }
  }

  // 1b. AAPL member listing (discovery stored its URL): member name, address, phone.
  const aapl = skip.aapl ? null : await findAaplListing(lender, opts).catch(() => null);
  if (aapl?.member) addPersonEvidence(lender, { name: aapl.member, title: null, source: 'aapl', url: aapl.url });
  if (skip.aapl) T(lender, 'owner', 'AAPL member directory', TOOLS.fetch, 'skipped', offWhy(true));
  else if (aapl?.member) T(lender, 'owner', 'AAPL member directory', TOOLS.fetch, 'found', `member: ${aapl.member} (no title; confirms a person only)`, aapl.url);
  else if (!aaplListingUrls(lender).length) T(lender, 'owner', 'AAPL member directory', TOOLS.fetch, 'skipped', 'lender not found in the AAPL directory by discovery');
  else T(lender, 'owner', 'AAPL member directory', TOOLS.fetch, 'none', 'listing has no member name (or points to another website)', aaplListingUrls(lender)[0]);

  // Where the lender is: discovery's hq, else the Google profile / AAPL / site address (for the register).
  const loc = us ? lenderLocation(lender, { site, aapl }) : null;
  if (loc && loc.source !== 'hq') lender.hqFound = loc;
  const state = loc?.state || null;

  // 2. State register + SEC Form D (independent of each other).
  const aliases = [...new Set([...companyVariants(lender.company).slice(1), ...legalNames(site)])];
  const cities = [...new Set([loc?.city, ...(site?.all || []).filter((p) => p.kind !== 'team').flatMap((p) => citiesInText(p.text, state))].filter(Boolean))].slice(0, 3);
  const zips = [...new Set([loc?.zip, ...(site?.all || []).filter((p) => p.kind !== 'team').flatMap((p) => zipsInText(p.text, state))].filter(Boolean))].slice(0, 4);
  const [reg, sec] = await Promise.all([
    skip.register ? null : findRegisterPeople(lender, { names: aliases, cities, zips, state, search, fetch: opts.fetch, fetchJson: opts.fetchJson, offline: opts.offline, render: opts.registerRender }).catch((e) => ({ people: [], notes: [`register: ${e.message}`], steps: [{ layer: 'State business register', tool: 'fetch', result: 'failed', detail: e.message }] })),
    skip.sec ? null : findSecPeople(lender, { names: aliases, fetch: opts.fetch, offline: opts.offline }).catch((e) => ({ people: [], filings: [], notes: [`sec: ${e.message}`], error: e.message })),
  ]);
  for (const p of reg?.people || []) addPersonEvidence(lender, { name: p.name, title: p.title, source: `state_register_${String(p.state).toLowerCase()}`, url: p.url });
  for (const p of sec?.people || []) addPersonEvidence(lender, { name: p.name, title: p.title, source: 'sec_form_d', url: p.url });
  reg?.notes?.forEach(note); sec?.notes?.forEach(note);
  if (skip.register) T(lender, 'owner', 'State business register', TOOLS.fetch, 'skipped', offWhy(true));
  for (const s of reg?.steps || []) T(lender, 'owner', s.layer, TOOLS[s.tool] || s.tool, s.result, s.detail, s.url);
  const SEC = 'SEC Form D related persons';
  if (skip.sec) T(lender, 'owner', SEC, TOOLS.sec, 'skipped', offWhy(true));
  else if (sec?.people?.length) T(lender, 'owner', SEC, TOOLS.sec, 'found', short(sec.people.map((p) => `${p.name} (${p.title})`)), sec.people[0].url);
  else if (sec?.error || (sec?.notes || []).some((n) => /unavailable|bad search/.test(n))) T(lender, 'owner', SEC, TOOLS.sec, 'failed', sec.error || sec.notes.find((n) => /unavailable|bad search/.test(n)));
  else if ((sec?.notes || []).some((n) => /refused/.test(n))) T(lender, 'owner', SEC, TOOLS.sec, 'blocked', `Form D found (${sec.filings?.[0]?.issuer || 'issuer'}) but sec.gov refused the filing download without a declared User-Agent (set SEC_USER_AGENT)`);
  else if (sec) T(lender, 'owner', SEC, TOOLS.sec, 'none', sec.filings?.length ? 'filing has no person related persons' : 'no Form D filed under the lender\'s name');

  // 3. NMLS people, if discovery (builder A) attached them: lender.nmls = { url, people|contacts: [{ name, title }] }.
  const nmlsPeople = lender.nmls?.people || lender.nmls?.contacts || [];
  for (const p of nmlsPeople) {
    if (p?.name) addPersonEvidence(lender, { name: p.name, title: p.title || null, source: 'nmls', url: p.url || lender.nmls.url || null });
  }
  if (!us) T(lender, 'owner', 'NMLS Consumer Access', TOOLS.fetch, 'skipped', usOnly);
  if (nmlsPeople.length) T(lender, 'owner', 'NMLS Consumer Access (from discovery)', TOOLS.fetch, 'found', short(nmlsPeople.map((p) => p.name).filter(Boolean)), lender.nmls.url || null);

  // 3b. SEC full-text search for the leaders we have that no filing names yet: confirms them when a Form D
  // of the lender's own entity lists them (works without the filing download).
  recomputeDecisionMaker(lender);
  const SECQ = 'SEC EDGAR full-text search (leader named in a Form D)';
  if (skip.sec && !us) T(lender, 'owner', SECQ, TOOLS.sec, 'skipped', usOnly);
  if (!skip.sec) {
    const toCheck = lender.people.filter((p) => personView(p, lender).best && !personView(p, lender).fams.has('sec')).map((p) => p.name).slice(0, 2);
    if (!toCheck.length) T(lender, 'owner', SECQ, TOOLS.sec, 'skipped', lender.people.some((p) => personView(p, lender).best) ? 'leaders already named in a Form D' : 'no leader found yet to check');
    else {
      const c = await confirmSecPeople(lender, { people: toCheck, names: aliases, fetch: opts.fetch, offline: opts.offline }).catch((e) => ({ confirmations: [], notes: [`sec: ${e.message}`] }));
      for (const x of c.confirmations) {
        const p = lender.people.find((q) => sameFullName(q.name, x.name));
        if (p && !p.sources.some((s) => s.source === 'sec_form_d' && s.url === x.url)) p.sources.push({ source: 'sec_form_d', url: x.url, detail: null, quote: `named in Form D of ${x.issuer} (${x.fileDate})` });
      }
      c.notes?.forEach(note);
      if (c.confirmations.length) for (const x of c.confirmations) T(lender, 'owner', SECQ, TOOLS.sec, 'found', `${x.name} named in Form D of ${x.issuer} (${x.fileDate})`, x.url);
      else if (c.notes?.length) T(lender, 'owner', SECQ, TOOLS.sec, 'failed', c.notes[0]);
      else T(lender, 'owner', SECQ, TOOLS.sec, 'none', `no Form D of the lender names ${short(toCheck)}`);
    }
  }

  // 4. LinkedIn search results, seeded with the leaders found so far.
  recomputeDecisionMaker(lender);
  const known = lender.people.filter((p) => personView(p, lender).best).map((p) => p.name).slice(0, 2);
  let li = null;
  const LIS = 'LinkedIn profiles in web search results';
  if (skip.linkedin) T(lender, 'owner', LIS, TOOLS.search, 'skipped', 'turned off for this run');
  else if (!search) T(lender, 'owner', LIS, TOOLS.search, 'skipped', 'no web search available');
  if (!skip.linkedin && search) {
    li = await searchLinkedIn(lender, { search, aliases, knownNames: known, lang: recordLang(lender) }).catch((e) => ({ people: [], company: null, notes: [`linkedin: ${e.message}`], error: e.message }));
    for (const m of li.people) addPersonEvidence(lender, { name: m.name, title: m.title, source: 'linkedin_search', url: m.url });
    li.notes?.forEach(note);
    if (li.company && !lender.linkedin.company) lender.linkedin.company = { url: li.company.url, confidence: 'likely', source: 'search' };
    const throttled = (li.notes || []).find((n) => /returned nothing|linkedin:/.test(n));
    if (li.people.length) T(lender, 'owner', LIS, TOOLS.search, 'found', short(li.people.map((p) => `${p.name}${p.title ? ` (${p.title})` : ''}: ${p.headline || ''}`.slice(0, 90)), 3), li.people[0].url);
    else if (li.error) T(lender, 'owner', LIS, TOOLS.search, 'failed', li.error);
    else T(lender, 'owner', LIS, TOOLS.search, throttled ? 'failed' : 'none', throttled || 'no profile whose headline names the company and a leadership role');
  }
  recomputeDecisionMaker(lender);

  // 4b. Third-party pages (press, podcasts, interviews, register mirrors) naming a known leader with the
  // company: a confirmation from another family, never a new person or title. Their LinkedIn results count
  // as a LinkedIn search result for the owner profile.
  const MEN = 'Web search mentions (press, podcasts, directories, register mirrors)';
  if (skip.mentions || skip.linkedin) T(lender, 'owner', MEN, TOOLS.search, 'skipped', 'turned off for this run');
  else if (!search) T(lender, 'owner', MEN, TOOLS.search, 'skipped', 'no web search available');
  if (!skip.mentions && !skip.linkedin && search) {
    const targets = mentionTargets(lender);
    if (!targets.length) T(lender, 'owner', MEN, TOOLS.search, 'skipped', lender.people.some((p) => personView(p, lender).best) ? 'leaders already confirmed by 4+ sources' : 'no leader found to check');
    if (targets.length) {
      const m = await findMentions(lender, { search, names: targets, aliases }).catch((e) => ({ mentions: [], linkedinResults: [], emails: [], notes: [`mentions: ${e.message}`] }));
      for (const x of m.mentions) {
        const p = lender.people.find((q) => sameFullName(q.name, x.name));
        if (p && !p.sources.some((s) => s.source === x.source && s.url === x.url)) p.sources.push({ source: x.source, url: x.url, detail: null, quote: x.quote });
      }
      if (m.mentions.length) for (const x of m.mentions.slice(0, 4)) T(lender, 'owner', MEN, TOOLS.search, 'found', `${x.name}: "${x.quote}" (${x.host})`, x.url);
      else T(lender, 'owner', MEN, TOOLS.search, (m.notes || []).length ? 'failed' : 'none', (m.notes || [])[0] || `no third-party page names ${short(targets)} with the company`);
      if (m.linkedinResults.length) {
        li = li || { people: [], company: null, notes: [] };
        const known = lender.people.filter((p) => personView(p, lender).best).map((p) => p.name);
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
    }
  }

  // 4b. The team page names someone without a title whom a directory already lists as the lender's contact
  // ("Jon Hayes" on the team page, "Jonathan Hayes" on an investor-club vendor list): the site backs that person up.
  for (const n of web.named || []) {
    const p = lender.people.find((x) => sameFullName(x.name, n.name));
    if (p && !p.sources.some((s) => familyOf(s.source) === 'website')) {
      addPersonEvidence(lender, { name: p.name, title: null, source: 'website', url: n.url });
      T(lender, 'owner', SITE, TOOLS.fetch, 'found', `${p.name} also named on the team page (no title there)`, n.url);
    }
  }

  // 5. The decision: leadership title + 2 independent source families = confirmed.
  const pick = chooseDecisionMaker(lender);
  lender.decisionMaker = pick.dm;
  const RULE = 'Decision rule (leadership title; 2 independent sources = confirmed)';
  const dm = lender.decisionMaker;
  if (dm) {
    const fams = [...new Set(dm.sources.map((s) => familyOf(s.source)))];
    if (dm.role === 'main contact') T(lender, 'owner', RULE, TOOLS.rules, 'found', `${dm.name}, main contact (not confirmed as owner): ${dm.basis}`, dm.sources[0]?.url || null);
    else T(lender, 'owner', RULE, TOOLS.rules, dm.confirmed ? 'confirmed' : 'found', `${dm.name}, ${dm.title}: ${dm.confirmed ? `confirmed by ${fams.length} independent sources` : 'one source only'} (${[...new Set(dm.sources.map((s) => s.source))].join(', ')})`, dm.sources[0]?.url || null);
    for (const l of pick.leaders.slice(1, 3)) if (!sameFullName(l.p.name, dm.name)) T(lender, 'owner', RULE, TOOLS.rules, 'rejected', `${l.p.name} (${l.best.title}): ranked below ${dm.name} (${l.fams.size} source famil${l.fams.size === 1 ? 'y' : 'ies'})`, l.p.sources[0]?.url || null);
  } else {
    T(lender, 'owner', RULE, TOOLS.rules, pick.leaders.length ? 'rejected' : 'none', `left blank: ${pick.why}`);
  }

  // 6. Owner LinkedIn: linked from the lender's own site = confirmed; search match per ENGINE.md rules.
  const LIL = `${siteWord} site link to a LinkedIn profile`; const LIR = 'LinkedIn search result for the decision maker';
  if (dm) {
    const fromSite = web.people.find((p) => p.linkedin && sameFullName(p.name, dm.name));
    const fromSearch = li?.people.find((p) => sameFullName(p.name, dm.name));
    if (fromSite) {
      lender.linkedin.owner = { url: fromSite.linkedin, confidence: 'confirmed', source: 'website' };
      T(lender, 'owner_linkedin', LIL, TOOLS.fetch, 'confirmed', `${dm.name}'s card on the ${siteWord.toLowerCase()}'s site links ${fromSite.linkedin}`, fromSite.linkedinUrl || fromSite.url);
    } else {
      T(lender, 'owner_linkedin', LIL, TOOLS.fetch, site?.home ? 'none' : 'skipped', site?.home ? `no LinkedIn link next to ${dm.name} on the site` : 'website not loaded');
      if (fromSearch) {
        const confirmed = dm.confirmed && fromSearch.hits >= 2;
        lender.linkedin.owner = { url: fromSearch.url, confidence: confirmed ? 'confirmed' : 'likely', source: 'search' };
        T(lender, 'owner_linkedin', LIR, TOOLS.search, confirmed ? 'confirmed' : 'found', `${fromSearch.url}: headline "${fromSearch.headline || ''}" ${confirmed ? '(2 searches agree, decision maker confirmed)' : '(likely: one search, or decision maker unconfirmed)'}`, fromSearch.url);
      } else {
        T(lender, 'owner_linkedin', LIR, TOOLS.search, !search || skip.linkedin ? 'skipped' : 'none', !search || skip.linkedin ? 'no web search this run' : `no result whose headline names ${dm.name} and the company`);
      }
    }
    const others = (li?.people || []).filter((p) => !sameFullName(p.name, dm.name)).slice(0, 2);
    for (const o of others) T(lender, 'owner_linkedin', LIR, TOOLS.search, 'rejected', `${o.name}: not the decision maker`, o.url);
  } else {
    T(lender, 'owner_linkedin', LIR, TOOLS.rules, 'skipped', 'no decision maker, so no owner profile is picked');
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
