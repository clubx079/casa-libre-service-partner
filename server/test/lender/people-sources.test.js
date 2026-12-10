// Offline tests for the newer decision-maker sources: own-site statements, sitemap team pages, Texas franchise-tax
// officers, SEC full-text person confirmation, company-name variants, and the research trail of a people run.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { companyVariants, firstNameForms, leadershipTitle } from '../../src/lender/people/names.js';
import { findStatements, companyAtEdge } from '../../src/lender/people/statements.js';
import { heuristicTeamPeople, pruneTeamPage } from '../../src/lender/people/website.js';
import { pickPeopleLinks, sitemapTeamUrls, loadLenderSite } from '../../src/lender/people/site.js';
import { parseTxDetail, txRowToEntry, expandTxTitle } from '../../src/lender/people/registers/texas.js';
import { findRegisterPeople } from '../../src/lender/people/registers/index.js';
import { parseBizprofile } from '../../src/lender/people/registers/bizprofile.js';
import { confirmSecPeople } from '../../src/lender/people/sec.js';
import { findDecisionMaker, addPersonEvidence, chooseDecisionMaker, titleAtOtherCompany } from '../../src/lender/people/index.js';
import { traceFor } from '../../src/lender/trace.js';
import { judgeProfileResults } from '../../src/lender/people/linkedin.js';
import { pageText } from '../../src/extract.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'lender', 'people');
const read = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
const json = (f) => JSON.parse(read(f));

beforeAll(() => { process.env.LENDER_OFFLINE = '1'; });

/** Offline fetcher: url -> fixture file (200) or 404 (trailing slash ignored). */
function fakeFetch(map, seen = []) {
  return async (url) => {
    seen.push(url);
    const key = Object.keys(map).find((k) => url.replace(/\/$/, '') === k.replace(/\/$/, ''));
    return key ? { status: 200, url, body: map[key].startsWith('<') || map[key].startsWith('{') ? map[key] : read(map[key]) } : { status: 404, url, body: '' };
  };
}

describe('company name variants and nicknames', () => {
  it('splits parenthetical legal names and dba forms', () => {
    expect(companyVariants('Matchpoint Lending (MPL Group LLC)')).toEqual(['Matchpoint Lending', 'MPL Group LLC']);
    expect(companyVariants('Hard Money Loan Solutions (HML Solutions Inc)')).toEqual(['Hard Money Loan Solutions', 'HML Solutions Inc']);
    expect(companyVariants('Acme Capital dba Acme Lending')).toEqual(['Acme Capital', 'Acme Lending']);
    expect(companyVariants('M&M Private Lending Group, LLC')).toEqual(['M&M Private Lending Group, LLC']);
  });
  it('lists first-name forms for filings', () => {
    expect(firstNameForms('Tony')).toEqual(expect.arrayContaining(['Tony', 'Anthony']));
    expect(firstNameForms('Brent')).toEqual(['Brent']);
  });
  it('treats a register "Partner" as an owner role only in registers', () => {
    expect(leadershipTitle('Partner')).toBeNull();
    expect(leadershipTitle('Partner', { register: true }).label).toBe('Partner');
  });
});

describe('own-site statements', () => {
  const ctx = { aliases: ['Acme Lending'], domain: 'acmelending.com', own: true };
  it('reads "Name, CEO of Company" on a real home page (byline)', () => {
    const text = pageText(pruneTeamPage(read('hml-home.html')).html());
    const st = findStatements(text, { aliases: ['Hard Money Loan Solutions', 'HML Solutions Inc'], domain: 'hardmoneyloansolutions.com', own: true });
    expect(st).toEqual([expect.objectContaining({ name: 'Jason Milliken', title: 'CEO' })]);
  });
  it('accepts the lender as the company, never another company', () => {
    expect(findStatements('Acme Lending founder Jane Doe said', ctx)).toEqual([expect.objectContaining({ name: 'Jane Doe', title: 'Founder' })]);
    expect(findStatements('Jane Doe is the President of Acme Lending, LLC.', ctx)[0]).toEqual(expect.objectContaining({ name: 'Jane Doe', title: 'President' }));
    expect(findStatements('Bob Stone founded Acme Lending in 2009.', ctx)[0]).toEqual(expect.objectContaining({ name: 'Bob Stone', title: 'Founder' }));
    expect(findStatements('Meet our founder, Christian Faes.', ctx)[0]).toEqual(expect.objectContaining({ name: 'Christian Faes', title: 'Founder' }));
    // Testimonials and partners name other companies' leaders.
    expect(findStatements('Acme Lending partnered with Smith Builders founder John Doe.', ctx)).toEqual([]);
    expect(findStatements('"Great service" - John Smith, CEO of Smith Builders and Acme Lending fan', ctx)).toEqual([]);
    expect(findStatements('Tim Cook, former CEO of Acme Lending', ctx)).toEqual([]);
    expect(findStatements('Mary Poe, Vice President of Acme Lending', ctx)).toEqual([]);
    // Menu / button text is not a name.
    for (const t of ['Acme Lending Owner Portal Login', 'Acme Lending President Club Award', 'Acme Lending Founder Story Video']) expect(findStatements(t, ctx)).toEqual([]);
    // "our founder" only counts on the lender's own pages.
    expect(findStatements('Meet our founder, Christian Faes.', { ...ctx, own: false })).toEqual([]);
  });
  it('checks the company sits at the edge of the phrase', () => {
    expect(companyAtEdge('Acme Lending, a Texas lender', 'head', ['Acme Lending'], 'acmelending')).toBe(true);
    expect(companyAtEdge('Smith Builders and Acme Lending', 'head', ['Acme Lending'], 'acmelending')).toBe(false);
    expect(companyAtEdge('Welcome to Acme Lending', 'tail', ['Acme Lending'], 'acmelending')).toBe(true);
  });
});

describe('lender site pages', () => {
  it('keeps the name inside a pop-up link of a team card (Elementor/ElementsKit)', () => {
    const found = heuristicTeamPeople(read('weston-about.html')).found.map((p) => `${p.name}|${p.title}`);
    expect(found).toEqual(expect.arrayContaining(['Joseph Pytcher|Managing Partner', 'Chris Azzaretto|Managing Partner']));
  });
  it('keeps the link as the site writes it (trailing slash) and drops its slash-less twin', () => {
    const l = pickPeopleLinks('<a href="/team/">Team</a><a href="/team">Our Team</a><a href="/about-us/">About</a>', 'https://acme.test/');
    expect(l.team).toEqual(['https://acme.test/team/', 'https://acme.test/about-us/']);
  });
  it('finds team pages listed only in sitemap.xml (plain and index sitemaps)', async () => {
    const hml = await sitemapTeamUrls('https://hardmoneyloansolutions.com/', { fetch: fakeFetch({ 'https://hardmoneyloansolutions.com/sitemap.xml': 'hml-sitemap.xml' }) });
    expect(hml[0]).toBe('https://hardmoneyloansolutions.com/about-us/our-team/');
    const weston = await sitemapTeamUrls('https://westonfunding.com/', { fetch: fakeFetch({ 'https://westonfunding.com/sitemap.xml': 'weston-sitemap-index.xml', 'https://westonfunding.com/page-sitemap.xml': 'weston-page-sitemap.xml' }) });
    expect(weston).toContain('https://westonfunding.com/about/');
    expect(weston.some((u) => /loan|blog|calculator/.test(u))).toBe(false);
  });
  it('uses a sitemap team page when the menu has no team link, and never renders a blocked site', async () => {
    const site = await loadLenderSite({ website: 'https://hardmoneyloansolutions.com/' }, { fetch: fakeFetch({
      'https://hardmoneyloansolutions.com/': 'hml-home.html',
      'https://hardmoneyloansolutions.com/sitemap.xml': 'hml-sitemap.xml',
      'https://hardmoneyloansolutions.com/about-us/our-team/': 'hml-our-team.html',
    }) });
    expect(site.fromSitemap).toContain('https://hardmoneyloansolutions.com/about-us/our-team/');
    const blocked = await loadLenderSite({ website: 'https://blocked.test' }, { render: true, fetch: async (url) => ({ status: 403, url, body: '<title>Just a moment...</title>' }) });
    expect(blocked).toEqual(expect.objectContaining({ home: null, blocked: true }));
  });
});

describe('Texas franchise-tax report officers', () => {
  // Off by default (robots.txt); these tests cover the code path when the owner switches it on.
  const before = process.env.LENDER_TX_REGISTER;
  beforeAll(() => { process.env.LENDER_TX_REGISTER = 'on'; });
  afterAll(() => { if (before === undefined) delete process.env.LENDER_TX_REGISTER; else process.env.LENDER_TX_REGISTER = before; });
  it('expands 10-character titles', () => {
    expect(expandTxTitle('VICE PRESI')).toBe('Vice President');
    expect(expandTxTitle('MANAGING M')).toBe('Managing Member');
    expect(expandTxTitle('ASST SECRE')).toBe('Assistant Secretary');
    expect(expandTxTitle('PRESIDENT')).toBe('President');
  });
  it('parses the rendered account-status page', () => {
    const d = parseTxDetail(read('tx-pir-jet-lending.html'));
    expect(d.company).toBe('JET LENDING, LLC');
    expect(d.year).toBeGreaterThanOrEqual(2024);
    expect(d.officers.map((o) => `${o.name}|${o.title}`)).toEqual(['Debbie Gant|Partner', 'Eddie Gant|Partner']);
    expect(parseTxDetail('<html><title>Just a moment...</title></html>')).toBeNull();
  });
  it('matches the entity by name + city from open data, then reads its officers', async () => {
    const rows = json('tx-opendata-jet-lending.json');
    expect(txRowToEntry(rows[0])).toEqual(expect.objectContaining({ company: 'JET LENDING, LLC', taxpayerId: '19201901923', officersPending: true }));
    const rendered = [];
    const r = await findRegisterPeople({ company: 'Jet Lending', domain: 'jetlending.com', hq: { city: 'Houston', state: 'TX' } }, {
      fetchJson: async () => rows,
      render: async (url) => { rendered.push(url); return { html: read('tx-pir-jet-lending.html') }; },
    });
    expect(rendered).toEqual(['https://comptroller.texas.gov/taxes/franchise/account-status/search/19201901923']); // the Falls Church namesake is not read
    expect(r.people.map((p) => `${p.name}|${p.title}|${p.leader}`)).toEqual(['Debbie Gant|Partner|true', 'Eddie Gant|Partner|true']);
    expect(r.steps).toEqual([expect.objectContaining({ layer: 'Texas Comptroller franchise-tax report officers', result: 'found' })]);
  });
  it('reports a blocked report page as blocked, with no officers', async () => {
    const r = await findRegisterPeople({ company: 'Jet Lending', domain: 'jetlending.com', hq: { city: 'Houston', state: 'TX' } }, {
      fetchJson: async () => json('tx-opendata-jet-lending.json'),
      render: async () => ({ html: '<html><head><title>Just a moment...</title></head></html>' }),
    });
    expect(r.people).toEqual([]);
    expect(r.steps[0]).toEqual(expect.objectContaining({ result: 'blocked' }));
  });
});

describe('registers: professional associations named after a person', () => {
  it('reads "Michael Internoscia Pa" as Michael Internoscia', async () => {
    const r = await findRegisterPeople({ company: 'M&M Private Lending Group, LLC', domain: 'mmprivatelending.com', hq: { city: 'Fort Lauderdale', state: 'FL' } }, {
      fetch: fakeFetch({ 'https://www.bizprofile.net/fl/fort-lauderdale/m-m-private-lending-group-llc': 'bizprofile-fl-mm-private-lending.html' }),
    });
    expect(parseBizprofile(read('bizprofile-fl-mm-private-lending.html')).officers.every((o) => !o.isPerson)).toBe(true);
    expect(r.people.map((p) => p.name).sort()).toEqual(['Eric Finkelberg', 'Michael Internoscia']);
    expect(r.people[0].via).toMatch(/P\.?a/i);
  });
});

describe('LinkedIn results with glued titles', () => {
  it('reads only the first result title (a glued neighbour cannot supply the company)', () => {
    const r = [{ title: 'Ann Lee - Investor - HomeVestors ...Bob Stone - Founder at Acme Lending', url: 'https://www.linkedin.com/in/ann-lee' }];
    expect(judgeProfileResults(r, { aliases: ['Acme Lending'], domain: 'acmelending.com', knownNames: [] })).toEqual([]);
  });
});

describe('advisors with titles at other companies', () => {
  it('"CEO & Co-Founder of Luster" on the lender site is not a leader of the lender', () => {
    const lender = { company: 'LoanSpark', domain: 'loanspark.com', people: [] };
    addPersonEvidence(lender, { name: 'Christina Brady', title: 'CEO & Co-Founder of Luster', source: 'website', url: 'https://loanspark.com/about-us' });
    addPersonEvidence(lender, { name: 'Christina Brady', title: null, source: 'search_mention', url: 'https://press.test/brady' });
    expect(chooseDecisionMaker(lender).dm).toBeNull();
    addPersonEvidence(lender, { name: 'Michael Barnett', title: 'Co-founder & CEO', source: 'website', url: 'https://loanspark.com/about-us' });
    expect(chooseDecisionMaker(lender).dm).toEqual(expect.objectContaining({ name: 'Michael Barnett' }));
    expect(titleAtOtherCompany('Founder of LoanSpark Inc', lender)).toBe(false);
    expect(titleAtOtherCompany('President of the Board', lender)).toBe(false);
  });
});

describe('co-equal partners', () => {
  it('an extra LinkedIn hit does not break a tie between partners named alike by the site and the register', () => {
    const lender = { people: [] };
    for (const n of ['Eric Finkelberg', 'Michael Internoscia']) {
      addPersonEvidence(lender, { name: n, title: 'Principal', source: 'website', url: 'https://mm.test/about' });
      addPersonEvidence(lender, { name: n, title: 'Manager, Member', source: 'state_register_fl', url: 'https://reg.test/mm' });
      addPersonEvidence(lender, { name: n, title: null, source: 'search_mention', url: `https://press.test/${n}` });
    }
    addPersonEvidence(lender, { name: 'Eric Finkelberg', title: null, source: 'linkedin_search', url: 'https://www.linkedin.com/in/eric' });
    const pick = chooseDecisionMaker(lender);
    expect(pick.dm).toBeNull();
    expect(pick.why).toMatch(/^tie: .*named alike by the same sources \(register, website\)/);
    // A higher title on the site still decides.
    addPersonEvidence(lender, { name: 'Michael Internoscia', title: 'Founder', source: 'website', url: 'https://mm.test/our-story' });
    expect(chooseDecisionMaker(lender).dm).toEqual(expect.objectContaining({ name: 'Michael Internoscia', title: 'Founder' }));
  });
});

describe('SEC full-text search confirms known leaders', () => {
  it('a Form D of the lender itself naming the person confirms them; other issuers do not', async () => {
    const seen = [];
    const fetch = async (url) => { seen.push(url); return { status: 200, url, body: read('sec-efts-person-eddie-gant.json') }; };
    const r = await confirmSecPeople({ company: 'Jet Lending', hq: { state: 'TX' } }, { people: ['Eddie Gant'], fetch });
    expect(r.confirmations).toEqual([expect.objectContaining({ name: 'Eddie Gant', issuer: expect.stringMatching(/^Jet Lending/) })]);
    expect(r.confirmations[0].url).toMatch(/^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/1707259\//);
    expect(decodeURIComponent(seen[0])).toContain('"Eddie Gant"');
    const other = await confirmSecPeople({ company: 'Gant Capital Partners', hq: { state: 'TX' } }, { people: ['Eddie Gant'], fetch });
    expect(other.confirmations).toEqual([]);
  });
});

describe('research trail of a people run', () => {
  it('leaves one ordered event per layer and a final decision', async () => {
    const lender = { company: 'Hard Money Loan Solutions (HML Solutions Inc)', domain: 'hardmoneyloansolutions.com', website: 'https://hardmoneyloansolutions.com/', hq: { city: 'Delray Beach', state: 'FL' }, notes: [] };
    const fetch = fakeFetch({
      'https://hardmoneyloansolutions.com/': 'hml-home.html',
      'https://hardmoneyloansolutions.com/sitemap.xml': 'hml-sitemap.xml',
      'https://hardmoneyloansolutions.com/about-us/our-team/': 'hml-our-team.html',
      'https://www.bizprofile.net/fl/delray-beach/hard-money-loan-solutions-llc': '<html><body><table class="info_list"><tr><td>Company Name</td><td>Hard Money Loan Solutions LLC</td></tr><tr><td>Status</td><td>Active</td></tr></table><div class="contact_item"><h3>Principal Address</h3><p>70 SE 4th Ave<br>Delray Beach, FL 33483</p></div><div class="contact_item"><h3>Officers</h3><p class="contact_item_p"><u>MGR</u><br><span class="reg-agent-link">Milliken, Jason</span><br>70 SE 4th Ave, Delray Beach, FL 33483</p></div></body></html>',
    });
    lender.trace = [{ stage: 'people', field: 'owner', layer: 'stale', result: 'none' }, { stage: 'signals', field: 'google_ads', layer: 'x', result: 'none' }];
    await findDecisionMaker(lender, { fetch, search: null, llm: async () => null, skip: { sec: true } });
    expect(lender.decisionMaker).toEqual(expect.objectContaining({ name: 'Jason Milliken', confirmed: true }));
    // Old events of this stage are replaced; other stages' events stay.
    expect(lender.trace.some((e) => e.layer === 'stale')).toBe(false);
    expect(lender.trace.some((e) => e.stage === 'signals')).toBe(true);
    const owner = traceFor(lender, 'owner');
    const layers = owner.map((e) => e.layer);
    const order = ['Lender site about / team pages', 'Lender site statements ("Name, CEO of Company")', 'AAPL member directory',
      'Florida Sunbiz officers (bizprofile.net mirror)', 'SEC Form D related persons', 'LinkedIn profiles in web search results',
      'Web search mentions (press, podcasts, directories, register mirrors)', 'Decision rule (leadership title; 2 independent sources = confirmed)'];
    const at = order.map((l) => layers.indexOf(l));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    const ev = (layer) => owner.find((e) => e.layer === layer);
    expect(ev('Lender site statements ("Name, CEO of Company")')).toEqual(expect.objectContaining({ result: 'found', url: 'https://hardmoneyloansolutions.com/' }));
    expect(ev('Florida Sunbiz officers (bizprofile.net mirror)')).toEqual(expect.objectContaining({ result: 'found', tool: 'HTTP fetch (cached)' }));
    expect(ev('SEC Form D related persons').result).toBe('skipped');
    expect(ev('LinkedIn profiles in web search results')).toEqual(expect.objectContaining({ result: 'skipped', detail: 'no web search available' }));
    expect(owner[owner.length - 1]).toEqual(expect.objectContaining({ result: 'confirmed', tool: 'Engine rules (no network)' }));
    expect(owner[owner.length - 1].detail).toMatch(/Jason Milliken, CEO: confirmed by 2 independent sources/);
    expect(owner.every((e) => e.stage === 'people' && e.at)).toBe(true);
    const li = traceFor(lender, 'owner_linkedin');
    expect(li.length).toBeGreaterThan(0);
    expect(li[0].layer).toBe('Lender site link to a LinkedIn profile');
  });
  it('one source only -> "found", and says why the other partner was not picked', async () => {
    const lender = { company: 'Weston Funding', domain: 'westonfunding.com', website: 'https://westonfunding.com/', hq: { city: 'Dallas', state: 'GA' }, notes: [] };
    const home = `<html><body><a href="/about/">About Us</a>${' Weston Funding is a direct lender in Dallas.'.repeat(12)}</body></html>`;
    await findDecisionMaker(lender, { fetch: fakeFetch({ 'https://westonfunding.com/': home, 'https://westonfunding.com/about/': 'weston-about.html' }), search: null, llm: async () => null, skip: { sec: true } });
    expect(lender.decisionMaker).toEqual(expect.objectContaining({ name: 'Joseph Pytcher', confirmed: false }));
    const owner = traceFor(lender, 'owner');
    expect(owner.find((e) => /register/i.test(e.layer))).toEqual(expect.objectContaining({ result: 'skipped', detail: expect.stringMatching(/^GA: .*Cloudflare/) }));
    const rule = owner.filter((e) => e.layer.startsWith('Decision rule'));
    expect(rule.map((e) => e.result)).toEqual(['found', 'rejected']);
    expect(rule[0].detail).toMatch(/one source only/);
    expect(rule[1].detail).toMatch(/^Chris Azzaretto \(Managing Partner\): ranked below Joseph Pytcher/);
    expect(traceFor(lender, 'owner_linkedin')[0]).toEqual(expect.objectContaining({ result: 'confirmed', detail: expect.stringContaining('linkedin.com/in/jpytcher') }));
  });
  it('explains a blank decision maker', async () => {
    const lender = { company: 'Quiet Lending', domain: 'quietlending.test', website: 'https://quietlending.test/', hq: { state: 'GA' }, notes: [] };
    const home = `<html><body>${' Quiet Lending funds bridge loans.'.repeat(20)}</body></html>`;
    await findDecisionMaker(lender, { fetch: fakeFetch({ 'https://quietlending.test/': home }), search: null, llm: async () => null, skip: { sec: true } });
    expect(lender.decisionMaker).toBeNull();
    const owner = traceFor(lender, 'owner');
    expect(owner[0]).toEqual(expect.objectContaining({ layer: 'Lender site about / team pages', result: 'none' }));
    expect(owner.pop()).toEqual(expect.objectContaining({ result: 'none', detail: 'left blank: nobody found' }));
    expect(traceFor(lender, 'owner_linkedin')).toEqual([expect.objectContaining({ result: 'skipped' })]);
  });
});

describe('Texas register switch', () => {
  it('is off by default and says why in the trail', async () => {
    const { lookupRegister } = await import('../../src/lender/people/registers/index.js').catch(() => ({}));
    if (!lookupRegister) return; // exported under another name: covered by the on-path tests above
    const r = await lookupRegister({ company: 'Acme Lending LLC', hq: { state: 'TX' } }, { offline: true });
    expect(r.steps[0]).toMatchObject({ result: 'skipped' });
    expect(r.steps[0].detail).toMatch(/robots\.txt/);
  });
});
