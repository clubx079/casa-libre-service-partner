import { looksLikeName, titleRank, splitName } from '../extract.js';

// Matching LinkedIn search results to a business and its people.
// A result is only accepted when it clearly belongs to this company (or, failing that,
// to a person we already know by name in the same city). A blank beats a wrong profile.

const GENERIC = new Set(('the and of at in for llc inc ltd co corp corporation company companies group pc pa pllc plc gmbh ' +
  'services service solutions dental dentistry clinic law firm office offices legal real estate realty properties property ' +
  'roofing construction contractors contractor contracting general plumbing heating electric electrical hvac ' +
  'restoration home homes care center centre studio agency associates partners brokers broker international ' +
  'family health medical spa salon').split(' '));

export const normText = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();

const tokens = (s) => normText(s).split(' ').filter((t) => t.length > 1);

/** Collapse a company name to comparable words, dropping legal suffixes and fillers. */
export function companyTokens(name) {
  return tokens(name).filter((t) => !['the', 'and', 'of', 'llc', 'inc', 'ltd', 'co', 'corp', 'pc', 'pa', 'pllc', 'plc', 'gmbh'].includes(t));
}

/**
 * How strongly does `text` mention this company? 0..1
 * aliases: different versions of the company name; domainLabel: "arringtonroofing" from arringtonroofing.com
 */
export function companyMatch(text, aliases, domainLabel) {
  const hay = ` ${normText(text)} `;
  const compact = hay.replace(/\s+/g, '');
  let best = 0;
  if (domainLabel && domainLabel.length >= 6 && compact.includes(domainLabel)) best = 1;
  for (const alias of aliases) {
    const t = companyTokens(alias);
    if (!t.length) continue;
    const distinctive = t.filter((x) => !GENERIC.has(x));
    // Must hit at least one distinctive word ("arrington"), not just "roofing".
    if (distinctive.length && !distinctive.some((x) => hay.includes(` ${x} `))) continue;
    const hit = t.filter((x) => hay.includes(` ${x} `)).length / t.length;
    // The joined name also counts: "DTX Construction" ~ "dtxconstruction".
    const joined = t.join('');
    const score = joined.length >= 6 && compact.includes(joined) ? 1 : hit;
    best = Math.max(best, score);
  }
  return best;
}

/** Same person? Tolerates middle names/initials: "Andrew S. Kryder" ~ "Andrew Kryder". */
export function sameName(a, b) {
  const x = splitName(a), y = splitName(b);
  const f1 = normText(x.first), f2 = normText(y.first), l1 = normText(x.last), l2 = normText(y.last);
  if (!f1 || !f2 || !l1 || !l2) return false;
  if (f1 !== f2 && !(f1.startsWith(f2) || f2.startsWith(f1))) return false;
  return l1 === l2 || normText(b).split(' ').includes(l1) || normText(a).split(' ').includes(l2);
}

/** "Chris Arrington - President at Arrington Roofing Co. | LinkedIn" -> parts */
export function parseResult(r) {
  if (!/linkedin\.com\/in\//i.test(r.url || '')) return null;
  const url = r.url.split('?')[0].replace(/^https?:\/\/[a-z]{2}\.linkedin\.com/i, 'https://www.linkedin.com').replace(/\/$/, '');
  const title = String(r.title || '').replace(/\s*\|\s*LinkedIn.*$/i, '').replace(/\s*-\s*LinkedIn.*$/i, '').trim();
  const parts = title.split(/\s+[-–—|]\s+/);
  const name = parts[0]?.replace(/,.*$/, '').replace(/\s*\(.*?\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  if (!looksLikeName(name) && !/^[A-Z][a-z]+\s+[A-Z]\.?\s?[A-Z][a-z]+/.test(name || '')) return null;
  return { name, headline: parts.slice(1).join(' - '), snippet: r.snippet || '', url };
}

/**
 * Score parsed results for a business.
 * ctx: { aliases, domainLabel, city, knownPeople: [{name}] }
 * Returns accepted matches: [{ name, title, linkedin, confidence, role, rank, matchedPerson }]
 */
export function scoreResults(results, ctx) {
  const out = [];
  for (const raw of results) {
    const p = parseResult(raw);
    if (!p) continue;
    const text = `${p.headline} ${p.snippet}`;
    const company = companyMatch(text, ctx.aliases, ctx.domainLabel);
    const known = (ctx.knownPeople || []).find((k) => sameName(k.name, p.name));
    const city = ctx.city && normText(text).includes(normText(ctx.city));
    const headRank = titleRank(p.headline);
    const rank = headRank || titleRank(p.snippet.slice(0, 160));
    let confidence = null;
    if (known) {
      // We already know this person from the website: the company anywhere in the result is enough.
      if (company >= 0.6) confidence = 'high';
      else if (city) confidence = 'medium';
    } else {
      // Someone new: their own headline must name the company AND a leadership title.
      // (Snippets mention clients and employers loosely: "Google Ads for AM Roofing".)
      const headCompany = companyMatch(p.headline, ctx.aliases, ctx.domainLabel);
      if (headCompany >= 0.6 && headRank?.rank >= 75) confidence = 'high';
      else if (headCompany >= 0.6 && headRank?.rank >= 50) confidence = 'medium';
    }
    if (!confidence) continue;
    out.push({
      name: known?.name || p.name,
      title: p.headline.replace(/\s+at\s+.*$/i, '').slice(0, 100) || rank?.label || '',
      linkedin: p.url,
      confidence,
      role: rank?.label || null,
      rank: rank?.rank || 20,
      matchedPerson: known?.name || null,
      source: 'linkedin-search',
    });
  }
  // One profile per person: keep the strongest. Two different profiles for the same known
  // person with equal confidence are ambiguous, so the person gets the first only at medium.
  const byPerson = new Map();
  for (const m of out) {
    const key = normText(m.matchedPerson || m.name);
    const prev = byPerson.get(key);
    const better = (a, b) => (a.confidence === 'high') - (b.confidence === 'high') || a.rank - b.rank;
    if (!prev) byPerson.set(key, m);
    else if (better(m, prev) > 0) byPerson.set(key, m);
    else if (prev.linkedin !== m.linkedin && better(m, prev) === 0) prev.confidence = 'medium';
  }
  return [...byPerson.values()].sort((a, b) => (b.confidence === 'high') - (a.confidence === 'high') || b.rank - a.rank);
}

/** Build the search queries for one business (at most two are used). */
export function buildQueries({ businessName, aliases, decisionMaker, city }) {
  const company = shortCompany(aliases[0] || businessName);
  const qs = [];
  if (decisionMaker) {
    qs.push(`site:linkedin.com/in "${decisionMaker}" ${company}`);
    // Engines silently return nothing under load; a differently worded query often gets through.
    qs.push(`"${decisionMaker}" ${company} linkedin`);
    qs.push(`site:linkedin.com/in "${decisionMaker}"${city ? ` ${city}` : ''}`);
  } else {
    qs.push(`site:linkedin.com/in "${company}" (owner OR founder OR CEO OR president)`);
    qs.push(`site:linkedin.com/in ${company} owner${city ? ` ${city}` : ''}`);
  }
  return qs;
}

// "Swish Dental - Midtown" -> "Swish Dental"; drops branch/location suffixes and legal forms.
export function shortCompany(name) {
  return String(name || '').split(/\s+[-–—|]\s+|\s*\(/)[0].replace(/,?\s+(llc|inc|ltd|l\.l\.c|p\.?c|p\.?a|pllc)\.?$/i, '').trim();
}

export function domainLabelOf(domain) {
  return domain ? normText(domain.split('.').slice(0, -1).join('')).replace(/\s+/g, '') : null;
}
