// Find a lender's own website from its name with the free ddgs search helper.
// A result is accepted only when the company name clearly matches the domain or the page title.
import { freeSearch } from '../../searchHelper.js';
import { normCompany, rootDomainOf } from '../schema.js';
import { jsonCacheGet, jsonCacheSet } from './fetch.js';
import { STATES } from './states.js';

// Hosts that are directories, data sites, socials or news: never a lender's own site.
const NOT_OWN_SITE = /(^|\.)(sfranalytics|elementix|privatelenderlink|flipperforce|biggerpockets|aaplonline|linkedin|facebook|instagram|twitter|x|youtube|tiktok|yelp|bbb|bizapedia|bisprofiles|corporationwiki|opencorporates|city-data|sunbiz|zoominfo|crunchbase|dnb|buzzfile|manta|nmlsconsumeraccess|compworth|lendersearch|nationalmortgageprofessional|scotsmanguide|wikipedia|glassdoor|indeed|mapquest|google|apple|yahoo|bing|duckduckgo|reddit|medium|prnewswire|businesswire|globenewswire|forecasa|rocketreach|signalhire|apollo|lusha|pitchbook|cbinsights|hardmoneyhome|lendingtree|nerdwallet|investopedia|chamberofcommerce|birdeye|trustpilot|loopnet|propertyshark|zillow|redfin|realtor|yellowpages|superpages|nmpmediacorp|housingwire|bloomberg|reuters|wsj|forbes|inc|sec|cbsnews|dandb|bizjournals|prweb|ein|einpresswire|trellis|courtlistener|justia|mortgagenewsdaily|privatemoneylenders|hardmoneylenders|connectinvestors|loanbase|fundingo|lenderhomepage|lendersdirectory|ycharts|owler|clutch|bloomberg|craft|leadiq|contactout|cognism|kaggle|github|companiesbio|bizprofile|opengovus|allbiz|cortera|bizstanding|companieslist|govtribe|sec.report|bizapedia|mortgageapply|lendersearch|hmdadata|ffiec|newsbreak|patch|issuu|scribd|slideshare|angi|houzz|nextdoor|alignable|crexi|biggerpockets)\.[a-z.]+$|\.gov$|\.edu$/i;

const GENERIC = new Set(['capital', 'lending', 'lender', 'lenders', 'loans', 'loan', 'financial', 'finance', 'funding', 'funds', 'fund',
  'mortgage', 'mortgages', 'investments', 'investment', 'investors', 'partners', 'private', 'money', 'hard', 'the', 'and', 'of', 'services',
  'solutions', 'holdings', 'realty', 'real', 'estate', 'properties', 'ventures', 'equity', 'credit', 'group', 'usa', 'us', 'america', 'american',
  'national', 'corp', 'company', 'enterprises', 'associates', 'management', 'advisors', 'financing', 'residential', 'commercial']);

const FILLER = new Set(['cap', 'fin', 'co', 'hq', 'inc', 'llc', 'grp', 'lend', 'lends', 'team', 'go', 'get', 'my', 'funds', 'usa', 'us', 'online', 'loan', 'cre', 'pro', 'direct', 'invest', ...STATES.map((x) => x.abbr.toLowerCase())]);
const squash = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export function nameTokens(company) {
  const all = normCompany(String(company || '').replace(/\(.*?\)/g, ' ')).split(' ').filter(Boolean);
  const distinctive = all.filter((t) => !GENERIC.has(t));
  return { all, distinctive };
}

/** Does the domain spell the company name? (all distinctive tokens, or the whole name squashed) */
export function domainMatchesName(domain, company) {
  const d = rootDomainOf(domain);
  if (!d) return false;
  const parts = d.split('.');
  const label = squash(parts[0]);
  const labelPlus = squash(parts.slice(0, -1).join('') + (parts.length === 2 && parts[1].length > 3 ? parts[1] : ''));
  const { all, distinctive } = nameTokens(company);
  if (!all.length) return false;
  const whole = squash(all.join(''));
  if (whole.length >= 5 && (label.includes(whole) || labelPlus.includes(whole))) return true;
  const toks = distinctive.length ? distinctive : all;
  const strong = toks.filter((t) => t.length >= 3 || /^\d+$/.test(t));
  if (!strong.length) return false;
  // Every distinctive token in the domain label (e.g. "Soviero Capital" -> sovierocapital.com).
  if (strong.every((t) => label.includes(t) || labelPlus.includes(t))) {
    // What is left of the label must be name words or generic filler ("lendzi" is not "Lendz").
    let rest = label;
    for (const t of [...all].sort((a, b) => b.length - a.length)) rest = rest.split(t).join('|');
    const leftovers = rest.split('|').filter(Boolean);
    const okLeft = leftovers.every((x) => GENERIC.has(x) || FILLER.has(x) || [...GENERIC].some((g) => g.length >= 4 && x === g));
    // A single short distinctive token needs more of the name in the label ("casa" alone is not enough).
    return okLeft && (strong.join('').length >= 5 || all.filter((t) => label.includes(t)).length >= 2);
  }
  return false;
}

/** Does the page title name the company (its full name as a phrase, trailing generic words optional)? */
export function titleMatchesName(title, company) {
  const { all, distinctive } = nameTokens(company);
  if (!distinctive.length) return false;
  const t = ' ' + normCompany(title) + ' ';
  let toks = all.slice();
  while (toks.length > 1 && GENERIC.has(toks[toks.length - 1]) && squash(toks.slice(0, -1).join('')).length >= 6) toks = toks.slice(0, -1);
  for (const cand of [all, toks]) {
    if (squash(cand.join('')).length >= 6 && t.includes(' ' + cand.join(' ') + ' ')) return true;
  }
  return false;
}

export function isOwnSiteCandidate(url) {
  if (!/^https?:\/\//i.test(String(url || ''))) return false;
  try {
    const u = new URL(url);
    return !NOT_OWN_SITE.test(u.hostname.replace(/^www\./, ''));
  } catch { return false; }
}

/** Pick the lender's site from search results: [{ title, url }] -> { website, domain, method, url } | null. */
export function pickWebsite(results, company) {
  const cands = (results || []).filter((r) => isOwnSiteCandidate(r.url));
  for (const r of cands) {
    if (domainMatchesName(r.url, company)) return { website: new URL(r.url).origin + '/', domain: rootDomainOf(r.url), method: 'domain', url: r.url, title: r.title };
  }
  for (const r of cands) {
    const depth = new URL(r.url).pathname.split('/').filter(Boolean).length;
    if (depth === 0 && titleMatchesName(r.title, company)) return { website: new URL(r.url).origin + '/', domain: rootDomainOf(r.url), method: 'title', url: r.url, title: r.title };
  }
  return null;
}

/**
 * Resolve a website for a company: first the lender directories that list websites (opts.directory, a
 * createDirectoryLookup() object: free, no search), then the web search. Search results are cached by
 * company+state (also negative results). search: null = directories only.
 * Returns { website, domain, method, url, query?, source?, detail? } or null.
 */
export async function resolveWebsite({ company, state, city, aliases = [] }, { search = freeSearch, directory = null, log, info = {} } = {}) {
  // info (optional, filled for the research trail): { cached, unavailable, queries, directory, skippedSearch }
  if (!company) return null;
  if (directory) {
    const d = await directory.lookup({ company, aliases, state, city }).catch((e) => ({ failed: e.message }));
    info.directory = d;
    if (d?.found) {
      const f = d.found;
      return { website: new URL(f.website).origin + '/', domain: f.domain, method: 'directory', url: f.url, title: f.name, source: f.source, detail: f.method };
    }
  }
  if (search === null) { info.skippedSearch = true; return null; }
  const key = `${normCompany(company)}|${state || ''}`;
  const cached = jsonCacheGet('lender-website', key, 60);
  // Re-check cached hits against the current matching rules (they were tightened over time).
  if (cached === null) { info.cached = true; return null; }
  if (cached && pickWebsite([{ url: cached.url, title: cached.title }], company)) { info.cached = true; return cached; }
  const queries = [`"${company.replace(/"/g, '')}" lender`, `${company} private money lender ${city || ''} ${state || ''}`.replace(/\s+/g, ' ').trim()];
  let found = null;
  let anyAnswer = false;
  for (const q of queries) {
    const res = await search(q, 8);
    if (res == null) continue;
    anyAnswer = true;
    found = pickWebsite(res, company);
    if (found) { found.query = q; break; }
  }
  if (found || anyAnswer) jsonCacheSet('lender-website', key, found); // don't cache "search was down"
  if (!anyAnswer) log?.(`resolveWebsite: search unavailable for ${company}`);
  info.unavailable = !anyAnswer;
  info.queries = queries.length;
  return found;
}
