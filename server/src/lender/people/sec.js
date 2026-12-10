// SEC EDGAR Form D: private lending funds list their executive officers / promoters.
// Search: free EDGAR full-text search (efts.sec.gov). Filing XML: www.sec.gov/Archives (primary_doc.xml).
// SEC asks automated clients to declare themselves in the User-Agent. We send a generic client name with no
// personal contact; on 2026-12-10 EFTS accepted it but the Archives host refused it ("undeclared automated tool").
// Set SEC_USER_AGENT (e.g. "CompanyName ops@company.com", the owner's choice) to enable the XML step.
import * as cheerio from 'cheerio';
import { cachedFetch } from './cache.js';
import { cleanPersonName, isPersonName, leadershipTitle, companyVariants, nameParts, firstNameForms } from './names.js';
import { normEntity } from './registers/index.js';

export const SEC_DEFAULT_UA = 'AirosoftsLeadgen/1.0 research';
const secUA = () => process.env.SEC_USER_AGENT || SEC_DEFAULT_UA;
export const secState = { archiveRefused: false };

/** Parse a Form D primary_doc.xml. Exported for tests. */
export function parseFormD(xml, url = null) {
  const $ = cheerio.load(xml, { xmlMode: true });
  const t = (el, sel) => $(el).find(sel).first().text().replace(/\s+/g, ' ').trim();
  const issuer = $('primaryIssuer').first();
  const out = {
    url,
    issuer: t(issuer, 'entityName') || null,
    cik: t(issuer, 'cik') || null,
    phone: t(issuer, 'issuerPhoneNumber') || null,
    address: [t(issuer, 'street1'), t(issuer, 'city'), t(issuer, 'stateOrCountry'), t(issuer, 'zipCode')].filter(Boolean).join(', ') || null,
    city: t(issuer, 'city') || null,
    state: t(issuer, 'stateOrCountry') || null,
    industry: t($.root(), 'industryGroupType') || null,
    filedAt: t($.root(), 'signatureDate') || null,
    people: [],
  };
  $('relatedPersonInfo').each((_, p) => {
    const first = t(p, 'relatedPersonName > firstName'); const middle = t(p, 'relatedPersonName > middleName');
    const last = t(p, 'relatedPersonName > lastName');
    const relationships = $(p).find('relatedPersonRelationshipList > relationship').map((__, r) => $(r).text().trim()).get();
    const clarification = t(p, 'relationshipClarification');
    const name = cleanPersonName([first, middle, last].filter(Boolean).join(' '));
    // The clarification ("Manager of Acme Lending, LLC", "COO of ...") says more than "Executive Officer".
    const title = clarification || relationships.join(', ');
    out.people.push({
      name, isPerson: isPersonName(name), title, relationships, clarification,
      city: t(p, 'relatedPersonAddress > city') || null, state: t(p, 'relatedPersonAddress > stateOrCountry') || null,
    });
  });
  return out;
}

/** Keep EFTS hits whose issuer name starts with the lender's name (funds: "Acme Lending Fund I, LP"). */
export function matchFilings(hits, { names, state }) {
  const keys = names.map(normEntity).filter((k) => k && k.replace(/\s/g, '').length >= 6);
  const out = [];
  for (const h of hits || []) {
    const s = h._source || {};
    const display = String(s.display_names?.[0] || '').replace(/\s*\(CIK.*$/i, '');
    const d = normEntity(display);
    if (!keys.some((k) => d === k || d.startsWith(k + ' '))) continue;
    if (state && s.biz_states?.length && !s.biz_states.includes(state)) continue;
    out.push({ issuer: display, cik: String(s.ciks?.[0] || '').replace(/^0+/, ''), adsh: s.adsh, fileDate: s.file_date, location: s.biz_locations?.[0] || null });
  }
  // Newest first, one per issuer.
  const seen = new Set();
  return out.sort((a, b) => String(b.fileDate).localeCompare(String(a.fileDate))).filter((f) => !seen.has(f.cik) && seen.add(f.cik));
}

export const formDUrl = (cik, adsh) => `https://www.sec.gov/Archives/edgar/data/${cik}/${String(adsh).replace(/-/g, '')}/primary_doc.xml`;
const indexUrl = (cik, adsh) => `https://www.sec.gov/Archives/edgar/data/${cik}/${String(adsh).replace(/-/g, '')}/${adsh}-index.htm`;

/**
 * Form D people for a lender.
 * opts: { names, fetch, offline, maxFilings }
 * Returns { filings, people: [{ name, title, leader, url, issuer }], phones: [{ value, url }], notes }
 */
export async function findSecPeople(lender, opts = {}) {
  const fetcher = opts.fetch || cachedFetch;
  const names = [...new Set([...companyVariants(lender.company), ...(opts.names || [])].filter(Boolean))];
  const res = { filings: [], people: [], phones: [], notes: [] };
  if (!names.length) return res;
  const q = encodeURIComponent(`"${names[0].replace(/"/g, '')}"`);
  const searchUrl = `https://efts.sec.gov/LATEST/search-index?q=${q}&forms=D`;
  const r = await fetcher(searchUrl, { ns: 'sec-efts', userAgent: secUA(), minIntervalMs: 300, maxAgeDays: 30, accept: 'application/json', offline: opts.offline });
  if (r.status !== 200) { res.notes.push(`sec: full-text search unavailable (${r.error || r.status})`); return res; }
  let data;
  try { data = JSON.parse(r.body); } catch { res.notes.push('sec: bad search answer'); return res; }
  res.filings = matchFilings(data.hits?.hits, { names, state: String(lender.hq?.state || '').toUpperCase() || null });
  if (!res.filings.length) return res;
  for (const f of res.filings.slice(0, opts.maxFilings ?? 2)) {
    const url = formDUrl(f.cik, f.adsh);
    const x = await fetcher(url, { ns: 'sec-formd', userAgent: secUA(), minIntervalMs: 300, maxAgeDays: 180, accept: 'application/xml,text/xml', offline: opts.offline });
    if (x.status !== 200 || !/<edgarSubmission/i.test(x.body)) {
      if (x.error === 'refused' || x.status === 403 || /host refused/.test(x.error || '')) {
        secState.archiveRefused = true;
        res.notes.push(`sec: Form D filing found (${f.issuer}, ${f.fileDate}) but sec.gov refused the generic User-Agent; set SEC_USER_AGENT to read officers: ${indexUrl(f.cik, f.adsh)}`);
        break;
      }
      continue;
    }
    const d = parseFormD(x.body, url);
    for (const p of d.people) {
      if (!p.isPerson) continue;
      res.people.push({ name: p.name, title: p.title, leader: Boolean(leadershipTitle(p.title, { register: true })), url, issuer: d.issuer });
    }
    if (d.phone) res.phones.push({ value: d.phone, url });
  }
  return res;
}

/**
 * Confirm known leaders through EDGAR full-text search: a Form D of the lender's own entity (issuer name =
 * the lender) that names the person (related person / signer). The search host answers the generic client;
 * the filing XML itself is not needed. Confirms people only: no new people, no titles.
 * opts: { people: [full name], names: [company names], fetch, offline, maxPeople }
 * Returns { confirmations: [{ name, url, issuer, fileDate }], checked: [name], notes }
 */
export async function confirmSecPeople(lender, opts = {}) {
  const fetcher = opts.fetch || cachedFetch;
  const names = [...new Set([...companyVariants(lender.company), ...(opts.names || [])].filter(Boolean))];
  const res = { confirmations: [], checked: [], notes: [] };
  if (!names.length) return res;
  const state = String(lender.hq?.state || '').toUpperCase() || null;
  for (const person of (opts.people || []).slice(0, opts.maxPeople ?? 2)) {
    const { first, last } = nameParts(person);
    if (!first || !last || first.length < 2) continue;
    res.checked.push(person);
    for (const f of firstNameForms(first).slice(0, 2)) {
      const url = `https://efts.sec.gov/LATEST/search-index?q=${encodeURIComponent(`"${f} ${last}"`)}&forms=D`;
      const r = await fetcher(url, { ns: 'sec-efts', userAgent: secUA(), minIntervalMs: 300, maxAgeDays: 30, accept: 'application/json', offline: opts.offline });
      if (r.status !== 200) { res.notes.push(`sec: person search unavailable (${r.error || r.status})`); return res; }
      let data;
      try { data = JSON.parse(r.body); } catch { continue; }
      const f1 = matchFilings(data.hits?.hits, { names, state })[0];
      if (f1) { res.confirmations.push({ name: person, url: indexUrl(f1.cik, f1.adsh), issuer: f1.issuer, fileDate: f1.fileDate }); break; }
    }
  }
  return res;
}
