import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanPersonName, isPersonName, sameFullName, leadershipTitle, expandRegisterTitle } from '../../src/lender/people/names.js';
import { parseBizprofile, candidateUrls } from '../../src/lender/people/registers/bizprofile.js';
import { nyRowToEntry, coRowToEntry } from '../../src/lender/people/registers/opendata.js';
import { findRegisterPeople, matchEntries, entityNameMatches } from '../../src/lender/people/registers/index.js';
import { parseFormD, matchFilings, findSecPeople, formDUrl } from '../../src/lender/people/sec.js';
import { judgeProfileResults, judgeCompanyResults, searchLinkedIn } from '../../src/lender/people/linkedin.js';
import { heuristicTeamPeople, findWebsitePeople, normalizeLinkedIn } from '../../src/lender/people/website.js';
import { pickPeopleLinks } from '../../src/lender/people/site.js';
import { groundPeople } from '../../src/lender/people/llm.js';
import { findDecisionMaker, recomputeDecisionMaker, addPersonEvidence, pendingConfirmations, citiesInText, zipsInText } from '../../src/lender/people/index.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'lender', 'people');
const read = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
const json = (f) => JSON.parse(read(f));

beforeAll(() => { process.env.LENDER_OFFLINE = '1'; });

/** Offline fetcher: url -> fixture file (200) or 404. */
function fakeFetch(map) {
  return async (url) => {
    const key = Object.keys(map).find((k) => url.replace(/\/$/, '') === k.replace(/\/$/, ''));
    return key ? { status: 200, url, body: read(map[key]) } : { status: 404, url, body: '' };
  };
}

describe('names', () => {
  it('cleans register-style and decorated names', () => {
    expect(cleanPersonName('AGOPIAN, ALEXIS')).toBe('Alexis Agopian');
    expect(cleanPersonName('Dr. Jane  Q. Doe, MBA')).toBe('Jane Q. Doe');
    expect(cleanPersonName('JOHN R MCKAY')).toBe('John R. McKay');
    expect(isPersonName('Fernandez Sardinas & Associates P.a.')).toBe(false);
    expect(isPersonName('GT Private Lending')).toBe(false);
  });
  it('matches full names strictly (no first-name prefixes), with nicknames', () => {
    expect(sameFullName('John Smith', 'Jo Smith')).toBe(false);
    expect(sameFullName('Andrew Kryder', 'Andy Kryder')).toBe(true);
    expect(sameFullName('Jenn Swank', 'Jennifer Swank')).toBe(true);
    expect(sameFullName('Robert J. Smith', 'Bob Smith')).toBe(true);
    expect(sameFullName('Robert J. Smith', 'Robert K. Smith')).toBe(false);
    expect(sameFullName('Maria Lopez-Garcia', 'Maria Garcia')).toBe(true);
    expect(sameFullName('Alexis Agopian', 'Alexei Agopian')).toBe(false);
    expect(sameFullName('H. Jack Miller', 'Jack Miller')).toBe(true); // legal name with a leading initial
    expect(sameFullName('H. Jack Miller', 'Ari Miller')).toBe(false);
  });
  it('knows leadership titles', () => {
    expect(leadershipTitle('Founder & CEO').label).toBe('Founder');
    expect(leadershipTitle('Vice President of Lending')).toBeNull();
    expect(leadershipTitle('Senior Loan Officer')).toBeNull();
    expect(leadershipTitle('Former CEO')).toBeNull();
    expect(leadershipTitle('Managing Member').label).toBe('Managing Member');
    // LLC member/manager roles count only from a legal register.
    expect(leadershipTitle('Manager, Member')).toBeNull();
    expect(leadershipTitle('Manager, Member', { register: true }).label).toBe('Member');
    expect(expandRegisterTitle('MGR')).toBe('Manager');
    expect(expandRegisterTitle('P D')).toBe('President, Director');
  });
});

describe('state registers', () => {
  it('parses a Florida (Sunbiz mirror) page: officers yes, registered agent separate', () => {
    const e = parseBizprofile(read('bizprofile-fl-gt-private-lending.html'), 'https://www.bizprofile.net/fl/miami/gt-private-lending-llc');
    expect(e.state).toBe('FL');
    expect(e.company).toBe('Gt Private Lending LLC');
    expect(e.documentNumber).toBe('L26000229151');
    expect(e.agent.name).toMatch(/Fernandez Sardinas/);
    expect(e.officers).toEqual([expect.objectContaining({ name: 'Alexis Agopian', title: 'Authorized Member', isPerson: true })]);
    expect(e.principalAddress).toMatch(/Miami, FL 33150/);
  });
  it('parses a California page with several principals', () => {
    const e = parseBizprofile(read('bizprofile-ca-pasadena-private-lending.html'), 'https://www.bizprofile.net/ca/pasadena/pasadena-private-lending-inc');
    expect(e.officers.map((o) => `${o.name}|${o.title}`)).toContain('Iain A Whyte|Chief Executive Officer');
    expect(e.officers).toHaveLength(5);
  });
  it('builds detail URLs from name + city', () => {
    expect(candidateUrls(['GT Private Lending'], 'FL', ['Miami'])[0]).toBe('https://www.bizprofile.net/fl/miami/gt-private-lending-llc');
  });
  it('matches entity by exact name and city/zip, never by industry words', () => {
    expect(entityNameMatches('Gt Private Lending LLC', ['GT Private Lending'], 'gtprivatelending.com')).toBe(true);
    expect(entityNameMatches('Luminary Private Lending LLC', ['GT Private Lending'], 'gtprivatelending.com')).toBe(false);
    const e = parseBizprofile(read('bizprofile-fl-gt-private-lending.html'), 'https://www.bizprofile.net/fl/miami/gt-private-lending-llc');
    expect(matchEntries([e], { names: ['GT Private Lending'], cities: ['Tampa'], state: 'FL' })).toHaveLength(0);
    expect(matchEntries([e], { names: ['GT Private Lending'], cities: ['Tampa'], zips: ['33150'], state: 'FL' })[0].match).toBe('name+address');
    expect(matchEntries([e], { names: ['GT Private Lending'], cities: ['Miami'], state: 'FL' })[0].match).toBe('name+city');
  });
  it('findRegisterPeople returns officers but not the registered agent', async () => {
    const lender = { company: 'GT Private Lending', domain: 'gtprivatelending.com', hq: { city: 'Miami', state: 'FL' } };
    const r = await findRegisterPeople(lender, { fetch: fakeFetch({ 'https://www.bizprofile.net/fl/miami/gt-private-lending-llc': 'bizprofile-fl-gt-private-lending.html' }) });
    expect(r.people).toEqual([expect.objectContaining({ name: 'Alexis Agopian', leader: true, state: 'FL', match: 'name+city' })]);
    expect(r.people.some((p) => /Fernandez/.test(p.name))).toBe(false);
  });
  it('notes states with no free officer source', async () => {
    const r = await findRegisterPeople({ company: 'Peach Lending', hq: { city: 'Atlanta', state: 'GA' } }, { fetch: fakeFetch({}) });
    expect(r.people).toEqual([]);
    expect(r.notes[0]).toMatch(/GA not searched \(.*Cloudflare/);
    expect(r.steps).toEqual([expect.objectContaining({ result: 'skipped' })]);
  });
  it('maps NY open data (CEO) and CO open data (no officers)', () => {
    const ny = json('ny-opendata-lending.json').map(nyRowToEntry);
    expect(ny[0].officers[0]).toEqual(expect.objectContaining({ name: 'Adam Kessler', title: 'CEO' }));
    const co = json('co-opendata-private-lending.json').map(coRowToEntry);
    expect(co[0].company).toBe('SK Private Lending LLC');
    expect(co[0].officers).toEqual([]);
    expect(co[1].agent.individual).toBe(false);
  });
});

describe('SEC Form D', () => {
  it('parses related persons of a real Form D', () => {
    const d = parseFormD(read('sec-formd-rain-city-capital.xml'));
    expect(d.issuer).toMatch(/Rain City Capital/i);
    expect(d.people.length).toBeGreaterThanOrEqual(3);
    expect(d.people.map((p) => p.name)).toContain('Fred Rea');
    expect(d.people.every((p) => p.relationships.length)).toBe(true);
  });
  it('matches filings by issuer name prefix and state', () => {
    const hits = json('sec-efts-rain-city-capital.json').hits.hits;
    const f = matchFilings(hits, { names: ['Rain City Capital'], state: 'WA' });
    expect(f).toHaveLength(1); // the income fund has another name; one filing per issuer (newest)
    expect(f[0]).toEqual(expect.objectContaining({ cik: '1512803', fileDate: '2026-11-24' }));
    expect(matchFilings(hits, { names: ['Rain City Capital'], state: 'FL' })).toHaveLength(0);
  });
  it('findSecPeople reads the newest filing', async () => {
    const hits = json('sec-efts-rain-city-capital.json');
    const newest = matchFilings(hits.hits.hits, { names: ['Rain City Capital'], state: 'WA' })[0];
    const fetch = async (url) => (url.includes('efts.sec.gov') ? { status: 200, body: JSON.stringify(hits) }
      : url === formDUrl(newest.cik, newest.adsh) ? { status: 200, body: read('sec-formd-rain-city-capital.xml') } : { status: 404, body: '' });
    const r = await findSecPeople({ company: 'Rain City Capital', hq: { state: 'WA' } }, { fetch });
    expect(r.people.map((p) => p.name)).toContain('Fred Rea');
    // The relationship clarification decides: the LLC's manager leads; CIO/COO/CRO are officers, not owners.
    expect(r.people.find((p) => p.name === 'Fred Rea')).toEqual(expect.objectContaining({ leader: true, title: expect.stringMatching(/^Manager of/) }));
    expect(r.people.find((p) => p.name === 'Rob Hartley')).toEqual(expect.objectContaining({ leader: false, title: 'CIO of Rain City Capital, LLC' }));
  });
  it('reports a refused archive instead of failing', async () => {
    const hits = json('sec-efts-rain-city-capital.json');
    const fetch = async (url) => (url.includes('efts.sec.gov') ? { status: 200, body: JSON.stringify(hits) } : { status: 403, error: 'refused', body: '' });
    const r = await findSecPeople({ company: 'Rain City Capital', hq: { state: 'WA' } }, { fetch });
    expect(r.people).toEqual([]);
    expect(r.notes[0]).toMatch(/refused the generic User-Agent/);
  });
});

describe('LinkedIn search results', () => {
  const ctx = { aliases: ['GT Private Lending'], domain: 'gtprivatelending.com' };
  it('known person: headline must name the company; namesakes elsewhere are dropped', () => {
    const r = judgeProfileResults(json('search-li-alexis-agopian.json'), { ...ctx, knownNames: ['Alexis Agopian'] });
    expect(r).toEqual([expect.objectContaining({ name: 'Alexis Agopian', url: 'https://www.linkedin.com/in/alexis-agopian', title: null, known: true })]);
  });
  it('unknown person: needs a leadership title in the headline too', () => {
    expect(judgeProfileResults(json('search-li-alexis-agopian.json'), ctx)).toEqual([]);
    const res = (title, url) => ({ title, url, snippet: '' });
    const out = judgeProfileResults([
      res('Jane Doe - Founder & CEO - GT Private Lending | LinkedIn', 'https://www.linkedin.com/in/jane-doe-1'),
      res('Mark Roe - Loan Officer at GT Private Lending | LinkedIn', 'https://www.linkedin.com/in/mark-roe'),
      res('Ann Lee - Former CEO at GT Private Lending | LinkedIn', 'https://www.linkedin.com/in/ann-lee'),
      res('Tom Fox - CEO at Blue Private Lending | LinkedIn', 'https://www.linkedin.com/in/tom-fox'),
    ], ctx);
    expect(out.map((o) => o.name)).toEqual(['Jane Doe']);
    expect(out[0].title).toBe('Founder & CEO');
  });
  it('company pages need a near-exact title', () => {
    expect(judgeCompanyResults([{ title: 'GT Private Lending | LinkedIn', url: 'https://www.linkedin.com/company/gt-private-lending' }], ctx).url).toBe('https://www.linkedin.com/company/gt-private-lending');
    expect(judgeCompanyResults([{ title: 'Private Lending Group | LinkedIn', url: 'https://www.linkedin.com/company/plg' }], ctx)).toBeNull();
  });
  it('retries when the engine returns only click-tracking links', async () => {
    const queries = [];
    const search = async (q) => {
      queries.push(q);
      if (q.startsWith('site:')) return json('search-li-rain-city-leaders.json'); // "/go/v1/..." urls
      return [{ title: 'Fred Rea - Rain City Capital | LinkedIn', url: 'https://www.linkedin.com/in/fredrea', snippet: '' }];
    };
    const r = await searchLinkedIn({ company: 'Rain City Capital', domain: 'raincitycapital.com' }, { search, knownNames: ['Fred Rea'] });
    expect(queries.some((q) => !q.startsWith('site:'))).toBe(true);
    expect(r.people[0]).toEqual(expect.objectContaining({ name: 'Fred Rea', url: 'https://www.linkedin.com/in/fredrea' }));
  });
});

describe('website team pages', () => {
  const page = `<html><body><nav><a href="/about">About</a></nav><main>
    <h1>Our Team</h1>
    <div class="member"><h3>Carlos Mendez</h3><p>Founder &amp; CEO</p><a href="https://www.linkedin.com/in/carlos-mendez-123">in</a></div>
    <div class="member"><h3>Lisa Monroe</h3><p>Loan Officer</p></div>
    <section class="testimonials"><div class="item"><p>"They closed in 7 days!"</p><h4>Peter Grant</h4><p>CEO</p></div></section>
    <div class="blog-posts"><h4>Sarah Long</h4><p>President</p></div>
  </main></body></html>`;
  it('reads team cards and ignores testimonials and blog blocks', () => {
    const { found } = heuristicTeamPeople(page);
    const names = found.map((p) => p.name);
    expect(names).toContain('Carlos Mendez');
    expect(names).not.toContain('Peter Grant');
    expect(names).not.toContain('Sarah Long');
  });
  it('links a LinkedIn profile from the person card', async () => {
    const fetch = async (url) => (url.endsWith('/about') ? { status: 200, url, body: page } : { status: 200, url, body: '<html><body><a href="/about">About us</a> Acme Lending funds fix and flip loans. '.padEnd(400, 'x') + '</body></html>' });
    const r = await findWebsitePeople({ company: 'Acme Lending', website: 'https://acme.test' }, { fetch, llm: async () => null });
    const carlos = r.people.find((p) => p.name === 'Carlos Mendez');
    expect(carlos).toEqual(expect.objectContaining({ leader: true, linkedin: 'https://www.linkedin.com/in/carlos-mendez-123' }));
  });
  it('the LLM checker only keeps grounded people', () => {
    const text = 'Meet the team. John Carver, Founder and CEO, started Acme in 2012.';
    const ok = groundPeople({ people: [
      { name: 'John Carver', title: 'Founder and CEO', quote: 'John Carver, Founder and CEO' },
      { name: 'Made Up', title: 'Owner', quote: 'Made Up, Owner' },
      { name: 'John Carver', title: 'CEO', quote: 'not in the page John Carver' },
    ] }, text);
    expect(ok).toEqual([expect.objectContaining({ name: 'John Carver', title: 'Founder and CEO' })]);
  });
  it('drops heuristic text matches the checker does not confirm', async () => {
    const about = '<html><body><main><h1>About Acme Lending</h1><p>Acme Lending was started to help investors. ' +
      'Testimonial: Bill Kane, President of Kane Homes, says Acme is great. Our founder Nora Bell has 20 years in lending.</p></main></body></html>';
    const fetch = async (url) => (url.endsWith('/about') ? { status: 200, url, body: about } : { status: 200, url, body: `<html><body><a href="/about">About</a>${' Acme Lending loans.'.repeat(30)}</body></html>` });
    const llm = async () => ({ people: [{ name: 'Nora Bell', title: 'Founder', quote: 'Our founder Nora Bell' }] });
    const r = await findWebsitePeople({ company: 'Acme Lending', website: 'https://acme.test' }, { fetch, llm });
    expect(r.people.map((p) => p.name)).toEqual(['Nora Bell']);
    expect(r.llmChecked).toBe(1);
  });
  it('picks about/team links, not loan or blog pages', () => {
    const html = '<a href="/about-us">About Us</a><a href="/our-team">Team</a><a href="/blog/meet-the-founder">x</a><a href="/loan-programs">Our Loans</a><a href="/contact">Contact</a>';
    const l = pickPeopleLinks(html, 'https://acme.test/');
    expect(l.team).toEqual(['https://acme.test/our-team', 'https://acme.test/about-us']);
    expect(l.contact).toEqual(['https://acme.test/contact']);
  });
  it('reads real team pages (page-builder cards, Squarespace data attributes, plain cards)', () => {
    const names = (f) => heuristicTeamPeople(read(f)).found.map((p) => `${p.name}|${p.title}`);
    expect(names('easystreet-leadership.html')).toContain('Stephen Hagerman|President');
    expect(names('easystreet-leadership.html').some((n) => /Leadership Team/.test(n))).toBe(false);
    expect(names('arixa-who-we-are.html')).toContain('Gregory Hebner|Chief Executive Officer');
    expect(names('welend-about.html')).toContain('Ruben Izgelov|CEO & FOUNDER');
    const alto = names('alto-about.html');
    expect(alto).toEqual(expect.arrayContaining(['Daniel Benarroch|Co-Founder & Managing Partner', 'Gabriel Sultan|Co-Founder & Managing Partner']));
    expect(alto.some((n) => n.startsWith('Daniel Benarroch Co'))).toBe(false);
    // "In 1993, Ari Miller started working for the company" is history, not a founder credit.
    expect(names('gelt-about.html').some((n) => n.startsWith('Ari Miller'))).toBe(false);
  });
  it('normalizes LinkedIn URLs', () => {
    expect(normalizeLinkedIn('https://uk.linkedin.com/in/jane-doe/?trk=x')).toBe('https://www.linkedin.com/in/jane-doe');
  });
});

describe('findDecisionMaker (offline, real fixtures)', () => {
  const siteMap = {
    'https://gtprivatelending.com/': 'gt-home.html',
    'https://gtprivatelending.com/about': 'gt-about.html',
    'https://gtprivatelending.com/contact': 'gt-contact.html',
    'https://www.bizprofile.net/fl/miami/gt-private-lending-llc': 'bizprofile-fl-gt-private-lending.html',
  };
  const search = async (q) => (q.includes('"Alexis Agopian"') ? json('search-li-alexis-agopian.json') : []);

  it('register + LinkedIn headline -> confirmed decision maker', async () => {
    const lender = { company: 'GT Private Lending', domain: 'gtprivatelending.com', website: 'https://gtprivatelending.com', hq: { city: 'Miami', state: 'FL' }, notes: [] };
    await findDecisionMaker(lender, { fetch: fakeFetch(siteMap), search, llm: async () => null, skip: { sec: true } });
    expect(lender.decisionMaker).toEqual(expect.objectContaining({ name: 'Alexis Agopian', firstName: 'Alexis', lastName: 'Agopian', title: 'Authorized Member', confirmed: true }));
    expect(lender.decisionMaker.sources.map((s) => s.source).sort()).toEqual(['linkedin_search', 'state_register_fl']);
    expect(lender.linkedin.owner).toEqual({ url: 'https://www.linkedin.com/in/alexis-agopian', confidence: 'likely', source: 'search' });
    expect(lender.stages.people).toBeTruthy();
  });

  it('one source only -> unconfirmed', async () => {
    const lender = { company: 'GT Private Lending', domain: 'gtprivatelending.com', website: 'https://gtprivatelending.com', hq: { city: 'Miami', state: 'FL' }, notes: [] };
    await findDecisionMaker(lender, { fetch: fakeFetch(siteMap), search: async () => [], llm: async () => null, skip: { sec: true } });
    expect(lender.decisionMaker).toEqual(expect.objectContaining({ name: 'Alexis Agopian', confirmed: false }));
    expect(pendingConfirmations(lender).map((p) => p.field)).toContain('decisionMaker');
  });

  it('a generic tie from one filing leaves the decision maker blank', () => {
    const lender = { people: [] };
    for (const n of ['Fred Rea', 'Rob Hartley', 'Ian Morell']) addPersonEvidence(lender, { name: n, title: 'Executive Officer', source: 'sec_form_d', url: 'u' });
    expect(recomputeDecisionMaker(lender).decisionMaker).toBeNull();
    addPersonEvidence(lender, { name: 'Rob Hartley', title: 'Founder', source: 'grok', url: 'g' });
    expect(recomputeDecisionMaker(lender).decisionMaker).toEqual(expect.objectContaining({ name: 'Rob Hartley', title: 'Founder', confirmed: true }));
  });

  it('finds cities and zips in site text', () => {
    expect(citiesInText('Visit 1085 NW 62nd St, Miami, FL 33150 today', 'FL')).toEqual(['Miami']);
    expect(zipsInText('1085 NW 62nd St, Miami, FL 33150', 'FL')).toEqual(['33150']);
  });
});
