// State business registers: find the lender's legal entity, match it by name + city, return its officers.
// Registered agents are never decision makers (often agent services or the lender's attorney).
import { lookupBizprofile, BIZPROFILE_STATES } from './bizprofile.js';
import { lookupNy, lookupCo } from './opendata.js';
import { leadershipTitle } from '../names.js';

// Why the other big lender states are not read (checked 2026-12-10 from this machine).
export const REGISTER_UNAVAILABLE = {
  TX: 'SOSDirect is paid',
  GA: 'ecorp.sos.ga.gov answers with a Cloudflare challenge page',
  NC: 'sosnc.gov answers with a Cloudflare block page',
  NJ: 'officer data only in paid NJ business records',
  CO: 'officers not published (open data has agent only; sos.state.co.us is Cloudflare-blocked)',
};

const SUFFIX = /\b(llc|l l c|inc|incorporated|corp|corporation|co|company|ltd|lp|llp|pllc|pa|the)\b/g;
export const normEntity = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/&/g, ' and ').replace(/[.'’]/g, '').replace(/,/g, ' ').replace(/[^a-z0-9]+/g, ' ').replace(SUFFIX, ' ').replace(/\s+/g, ' ').trim();
const normCity = (s) => String(s || '').toLowerCase().replace(/[^a-z]/g, '').replace(/^(saint|st)/, 'st');

export function domainLabel(domain) {
  return String(domain || '').toLowerCase().replace(/^www\./, '').split('.')[0].replace(/[^a-z0-9]/g, '');
}

/** Does the register entity name match the lender (strict: same words, or same as the domain)? */
export function entityNameMatches(entityName, names, domain) {
  const e = normEntity(entityName);
  if (!e) return false;
  if (names.some((n) => normEntity(n) && normEntity(n) === e)) return true;
  const label = domainLabel(domain);
  return label.length >= 6 && e.replace(/\s+/g, '') === label;
}

export function citiesOf(entry) {
  const out = new Set(entry.cities || []);
  for (const a of [entry.principalAddress, entry.mailingAddress, ...(entry.officers || []).map((o) => o.address)]) {
    const m = String(a || '').match(/,\s*([A-Za-z .'-]{2,40}),\s*([A-Z]{2})\b/);
    if (m) out.add(m[1].trim());
  }
  return [...out];
}

/**
 * Match register entries to the lender.
 * cities: known lender cities (HQ + addresses on its website). With no city known, name + state is accepted.
 */
export function zipsOf(entry) {
  const out = new Set();
  for (const a of [entry.principalAddress, entry.mailingAddress, ...(entry.officers || []).map((o) => o.address)]) for (const m of String(a || '').matchAll(/\b[A-Z]{2}\s+(\d{5})\b/g)) out.add(m[1]);
  return [...out];
}

export function matchEntries(entries, { names, domain, cities, state, zips = [] }) {
  const lc = cities.map(normCity).filter(Boolean);
  const matched = [];
  for (const e of entries) {
    if (!entityNameMatches(e.company, names, domain)) continue;
    const ec = citiesOf(e).map(normCity);
    let how = null;
    if (zips.length && zipsOf(e).some((z) => zips.includes(z))) how = 'name+address';
    else if (lc.length && ec.some((c) => lc.includes(c))) how = 'name+city';
    else if (!lc.length && (!state || e.state === state)) how = 'name+state';
    if (!how) continue;
    const inactive = /inactive|dissolved|revoked|withdrawn|delinquent|cancel/i.test(e.status || '');
    matched.push({ ...e, match: how, inactive });
  }
  // Prefer active entities; an inactive one is used only if nothing active matched.
  const active = matched.filter((m) => !m.inactive);
  return active.length ? active : matched;
}

/**
 * Officers of the lender's entity in its state register.
 * opts: { names, cities, zips, state (overrides lender.hq.state, e.g. from the Google profile address), search, fetch, fetchJson, offline }
 * Returns { entries, people: [{ name, title, leader, url, state, entity, match }], notes }
 */
export async function findRegisterPeople(lender, opts = {}) {
  const state = String(opts.state || lender.hq?.state || '').toUpperCase();
  const names = [...new Set([lender.company, ...(opts.names || [])].filter(Boolean))];
  const cities = [...new Set([lender.hq?.city, ...(opts.cities || [])].filter(Boolean))];
  const res = { entries: [], people: [], notes: [] };
  if (!state || !names.length) { res.notes.push('register: no state/company'); return res; }
  const ctx = { names, cities, state, search: opts.search, fetch: opts.fetch, fetchJson: opts.fetchJson, offline: opts.offline };
  let found = [];
  try {
    if (BIZPROFILE_STATES.has(state)) found = await lookupBizprofile(ctx);
    if (state === 'NY') found = [...found, ...await lookupNy(ctx)];
    if (state === 'CO') found = await lookupCo(ctx);
  } catch (e) {
    res.notes.push(`register: lookup failed (${e.message})`);
  }
  if (!BIZPROFILE_STATES.has(state) && state !== 'NY' && state !== 'CO') {
    res.notes.push(`register: ${state} not searched (${REGISTER_UNAVAILABLE[state] || 'no free officer source wired'})`);
    return res;
  }
  res.entries = matchEntries(found, { names, domain: lender.domain, cities, state, zips: opts.zips || [] });
  if (!res.entries.length) { res.notes.push(`register: no ${state} entity matched "${names[0]}"${cities.length ? ` in ${cities.join('/')}` : ''}`); return res; }
  for (const e of res.entries) {
    for (const o of e.officers) {
      if (!o.isPerson) continue;
      res.people.push({
        name: o.name, title: o.title, leader: Boolean(leadershipTitle(o.title, { register: true })),
        url: e.url, state: e.state, entity: e.company, match: e.match,
      });
    }
  }
  if (state === 'CO') res.notes.push('register: CO publishes no officers (agent only)');
  return res;
}
