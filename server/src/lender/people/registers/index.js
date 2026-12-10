// State business registers: find the lender's legal entity, match it by name + city, return its officers.
// Registered agents are never decision makers (often agent services or the lender's attorney).
import { lookupBizprofile, BIZPROFILE_STATES } from './bizprofile.js';
import { lookupNy, lookupCo } from './opendata.js';
import { lookupTx, loadTxOfficers } from './texas.js';
import { leadershipTitle, companyVariants, cleanPersonName, isPersonName } from '../names.js';

// Why the other big lender states are not read (checked 2026-12-10 from this machine).
export const REGISTER_UNAVAILABLE = {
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

const STATE_NAME = { FL: 'Florida', CA: 'California', AZ: 'Arizona', NY: 'New York', WA: 'Washington', TX: 'Texas', CO: 'Colorado' };

/** Human name of the register layer for a state (for the research trail). */
export function registerLayer(state) {
  if (state === 'FL') return 'Florida Sunbiz officers (bizprofile.net mirror)';
  if (BIZPROFILE_STATES.has(state)) return `${STATE_NAME[state]} register officers (bizprofile.net mirror)`;
  if (state === 'TX') return 'Texas Comptroller franchise-tax report officers';
  if (state === 'CO') return 'Colorado open-data register';
  return `${state || 'State'} business register`;
}

// "Michael Internoscia P.A." (a professional association is owned by the professional it is named after).
const PRO_ASSOC = /,?\s+(p\.?\s?a\.?|p\.?l\.?l\.?c\.?|p\.?c\.?)$/i;
function officerPerson(o) {
  if (o.isPerson) return { name: o.name, via: null };
  const raw = String(o.rawName || o.name || '');
  if (!PRO_ASSOC.test(raw)) return null;
  const name = cleanPersonName(raw.replace(PRO_ASSOC, ''));
  return isPersonName(name) ? { name, via: raw } : null;
}

/**
 * Officers of the lender's entity in its state register.
 * opts: { names, cities, zips, state (overrides lender.hq.state, e.g. from the Google profile address), search, fetch, fetchJson, render, offline }
 * Returns { entries, people: [{ name, title, leader, url, state, entity, match }], notes,
 *           steps: [{ layer, tool, result, detail, url }] (for the research trail) }
 */
export async function findRegisterPeople(lender, opts = {}) {
  const state = String(opts.state || lender.hq?.state || '').toUpperCase();
  const names = [...new Set([...companyVariants(lender.company), ...(opts.names || [])].filter(Boolean))];
  const cities = [...new Set([lender.hq?.city, ...(opts.cities || [])].filter(Boolean))];
  const res = { entries: [], people: [], notes: [], steps: [] };
  const layer = registerLayer(state);
  const tool = state === 'TX' ? 'browser' : 'fetch';
  const step = (result, detail, url = null) => res.steps.push({ layer, tool, result, detail, url });
  if (!state || !names.length) {
    res.notes.push('register: no state/company');
    step('skipped', !state ? 'state of the lender unknown' : 'no company name');
    return res;
  }
  // Texas officer pages load their data from a path robots.txt disallows: off unless LENDER_TX_REGISTER=on.
  if (state === 'TX' && !(opts.txRegister ?? process.env.LENDER_TX_REGISTER === 'on')) {
    res.notes.push('register: TX not searched (Texas Comptroller officer data is behind a robots.txt-disallowed path; off by default)');
    step('skipped', 'TX: Comptroller officer data comes from a path robots.txt disallows (switched off; LENDER_TX_REGISTER=on to allow)');
    return res;
  }
  const supported = BIZPROFILE_STATES.has(state) || ['NY', 'CO', 'TX'].includes(state);
  if (!supported) {
    const why = REGISTER_UNAVAILABLE[state] || 'no free officer source wired';
    res.notes.push(`register: ${state} not searched (${why})`);
    step('skipped', `${state}: ${why}`);
    return res;
  }
  const ctx = { names, cities, state, search: opts.search, fetch: opts.fetch, fetchJson: opts.fetchJson, offline: opts.offline, render: opts.render };
  let found = [];
  try {
    if (BIZPROFILE_STATES.has(state)) found = await lookupBizprofile(ctx);
    if (state === 'NY') found = [...found, ...await lookupNy(ctx)];
    if (state === 'CO') found = await lookupCo(ctx);
    if (state === 'TX') {
      for (const n of names.slice(0, 2)) {
        found = await lookupTx({ ...ctx, names: [n] });
        if (matchEntries(found, { names, domain: lender.domain, cities, state, zips: opts.zips || [] }).length) break;
      }
    }
  } catch (e) {
    res.notes.push(`register: lookup failed (${e.message})`);
    step('failed', `lookup failed (${e.message})`);
    return res;
  }
  res.entries = matchEntries(found, { names, domain: lender.domain, cities, state, zips: opts.zips || [] });
  if (!res.entries.length) {
    const why = `no ${state} entity matched "${names[0]}"${cities.length ? ` in ${cities.join('/')}` : ''}`;
    res.notes.push(`register: ${why}`);
    step('none', `${why}${found.length ? ` (${found.length} similar names, other name/city)` : ''}`);
    return res;
  }
  // Texas: officers come from the entity's franchise-tax report page (rendered), only for matched entities.
  for (const e of res.entries.filter((x) => x.officersPending).slice(0, 2)) {
    const r = await loadTxOfficers(e, ctx);
    if (!r.ok) {
      res.notes.push(`register: TX report of ${e.company} not read (${r.why})`);
      step(r.why === 'blocked' ? 'blocked' : r.why === 'offline' ? 'skipped' : r.why.startsWith('old report') ? 'rejected' : 'failed', `${e.company}: ${r.why === 'offline' ? 'offline run, report page not cached' : r.why}`, e.url);
      e.officers = [];
    }
  }
  for (const e of res.entries) {
    const before = res.people.length;
    for (const o of e.officers || []) {
      const person = officerPerson(o);
      if (!person) continue;
      res.people.push({
        name: person.name, title: o.title, leader: Boolean(leadershipTitle(o.title, { register: true })),
        url: e.url, state: e.state, entity: e.company, match: e.match, via: person.via,
      });
    }
    const got = res.people.slice(before);
    if (got.length) step('found', `${e.company} (${e.match}${e.reportYear ? `, report ${e.reportYear}` : ''}): ${got.map((p) => `${p.name} (${p.title})`).join(', ')}`, e.url);
    else if (!res.steps.some((x) => x.url === e.url)) step('none', `${e.company} (${e.match}): no person officers listed${e.agent?.name ? '; registered agent is never used as the owner' : ''}`, e.url);
  }
  if (state === 'CO') res.notes.push('register: CO publishes no officers (agent only)');
  return res;
}
