// LinkedIn people and company pages from SEARCH RESULTS only (never fetches linkedin.com).
// Strict rules: the result's own headline (title line, not the snippet) must name the company AND a leadership
// title, and the profile name must be a full first + last name. Known names match first/last exactly (or a
// nickname pair), never by prefix.
import { parseResult, companyMatch, domainLabelOf, shortCompany } from '../../enrich/linkedin.js';
import { isPersonName, cleanPersonName, sameFullName, leadershipTitle } from './names.js';
import { normalizeLinkedIn } from './website.js';
import { firstTitle } from './mentions.js';

const FORMER = /\b(former(ly)?|ex-|previously|retired|past)\b/i;

/** Parse a search result for a person profile; null if it isn't one. Exported for tests. */
export function parseProfileResult(r) {
  // The search helper sometimes glues the next results' titles onto this one ("... - HomeVestors ...Alex Buriak - Founder").
  const p = parseResult({ ...r, title: firstTitle(r?.title) });
  if (!p) return null;
  const name = cleanPersonName(p.name);
  if (!isPersonName(name)) return null;
  return { name, headline: p.headline, snippet: p.snippet, url: normalizeLinkedIn(p.url) || p.url };
}

/**
 * Judge person results for one company.
 * ctx: { aliases: [company names], domain, knownNames: [name] }
 * Returns [{ name, title, url, headline, known: bool }]
 */
export function judgeProfileResults(results, ctx) {
  const label = domainLabelOf(ctx.domain);
  const out = [];
  for (const r of results || []) {
    const p = parseProfileResult(r);
    if (!p || !p.headline || FORMER.test(p.headline)) continue;
    // The headline must name the company; the snippet alone is not enough (it mentions clients, past jobs).
    if (companyMatch(p.headline, ctx.aliases, label) < 0.8) continue;
    // Title is the headline part before the company: "Founder & CEO at Acme Lending" -> "Founder & CEO".
    const title = p.headline.split(/\s+(?:at|@|en|em|-|–|—|\|)\s+/)[0].trim();
    const lead = leadershipTitle(title, { lang: ctx.lang }) || leadershipTitle(p.headline, { lang: ctx.lang });
    const known = (ctx.knownNames || []).find((k) => sameFullName(k, p.name)) || null;
    // Someone new needs a leadership title in the headline. A person we already know from the site/register
    // only needs the headline to name the company ("Alexis Agopian - GT Private Lending"): it confirms the
    // person, not a title (title stays null so it never makes anyone a leader on its own).
    if (!lead && !known) continue;
    if (out.some((o) => o.url === p.url)) continue;
    const t = lead ? (leadershipTitle(title, { lang: ctx.lang }) ? title.slice(0, 80) : lead.label) : null;
    out.push({ name: known || p.name, title: t, url: p.url, headline: p.headline, known: Boolean(known) });
  }
  return out;
}

/** Company page results: "Acme Lending | LinkedIn" with linkedin.com/company/... */
export function judgeCompanyResults(results, ctx) {
  const label = domainLabelOf(ctx.domain);
  for (const r of results || []) {
    const url = normalizeLinkedIn(r.url);
    if (!url || !/\/company\//.test(url)) continue;
    const title = String(r.title || '').replace(/\s*[|-]\s*LinkedIn.*$/i, '').trim();
    if (companyMatch(title, ctx.aliases, label) >= 0.9) return { url, title };
  }
  return null;
}

/**
 * Search LinkedIn people for a lender.
 * opts: { search: async (query) => [{ title, url, snippet }] | null, aliases, knownNames }
 * Returns { people: [{ name, title, url, headline, known, hits }], company: { url, title } | null, notes }
 * `hits` = how many different queries returned the same profile (2 = a second search agrees).
 */
export async function searchLinkedIn(lender, opts = {}) {
  const res = { people: [], company: null, notes: [] };
  if (!opts.search) { res.notes.push('linkedin: no search available'); return res; }
  const aliases = [...new Set([lender.company, ...(opts.aliases || [])].filter(Boolean))];
  const company = shortCompany(aliases[0] || lender.domain || '');
  if (!company) return res;
  const lang = opts.lang || 'en';
  const ctx = { aliases, domain: lender.domain, knownNames: opts.knownNames || [], lang };
  const queries = [];
  for (const n of (opts.knownNames || []).slice(0, 2)) queries.push(`site:linkedin.com/in "${n}" "${company}"`);
  // Spanish / Portuguese headlines say "Fundador", "Dueño", "Gerente General", "Sócio".
  if (lang === 'es') queries.push(`site:linkedin.com/in "${company}" (fundador OR dueño OR propietario OR "gerente general" OR director OR CEO)`);
  else if (lang === 'pt') queries.push(`site:linkedin.com/in "${company}" (fundador OR proprietário OR sócio OR diretor OR CEO)`);
  else queries.push(`site:linkedin.com/in "${company}" (founder OR owner OR CEO OR president OR principal)`);
  if (!(opts.knownNames || []).length) queries.push(lang === 'en' ? `"${company}" linkedin founder OR owner OR CEO` : `"${company}" linkedin fundador OR CEO OR ${lang === 'es' ? 'dueño' : 'sócio'}`);
  let failed = 0;
  // Bing sometimes answers with relative click-tracking links ("/go/v1/...") instead of profile URLs;
  // such a result set is useless, so the query is retried once in other words.
  const absolute = (rs) => (rs || []).filter((r) => /^https?:\/\//i.test(r.url || ''));
  const variant = (q) => q.replace(/^site:linkedin\.com\/in\s+/, '') + ' linkedin';
  for (const q of queries) {
    let results = await opts.search(q);
    if (results && results.length && !absolute(results).length) {
      results = await opts.search(variant(q));
      if (results && !absolute(results).length) results = null;
    }
    if (!results) { failed += 1; continue; }
    for (const m of judgeProfileResults(results, ctx)) {
      const prev = res.people.find((p) => p.url === m.url);
      if (prev) prev.hits += 1;
      else res.people.push({ ...m, hits: 1 });
    }
    if (!res.company) res.company = judgeCompanyResults(results, ctx);
  }
  if (!res.company) {
    const results = await opts.search(`site:linkedin.com/company "${company}"`);
    if (results) res.company = judgeCompanyResults(results, ctx);
    else failed += 1;
  }
  if (failed) res.notes.push(`linkedin: ${failed} search(es) returned nothing (engine throttled?)`);
  // Two different profiles for the same name are ambiguous: drop both.
  res.people = res.people.filter((p) => res.people.filter((o) => sameFullName(o.name, p.name)).length === 1);
  return res;
}
