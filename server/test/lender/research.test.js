// New owner-research sources (AAPL listing, HQ from the Google profile for the register, third-party mentions,
// author pages, initials emails), honest email/phone labels, the upgraded Grok item and research completeness.
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAaplListing, aaplListingUrls, findAaplListing } from '../../src/lender/people/aapl.js';
import { parseUsAddress, siteAddress, lenderLocation } from '../../src/lender/people/location.js';
import { firstTitle, nameOffsets, mentionQuote, judgeMentionResults } from '../../src/lender/people/mentions.js';
import { findDecisionMaker, mentionTargets, recomputeDecisionMaker, addPersonEvidence } from '../../src/lender/people/index.js';
import { emailBelongsTo, initialsOf, collectSiteEmails, ownerEmailCandidates } from '../../src/lender/contacts/emails.js';
import { decideOwnerEmail, findContacts } from '../../src/lender/contacts/index.js';
import { phoneNearName } from '../../src/lender/contacts/phones.js';
import { authorLinks, authorLinkedIn } from '../../src/lender/contacts/author.js';
import { buildGrokJob, grokPrompt, applyGrokItem, trafficEstimate, ITEM_TEMPLATE } from '../../src/lender/grok.js';
import { researchCompleteness, applyResearch, ownerFamilies } from '../../src/lender/research.js';
import { newLender } from '../../src/lender/schema.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'lender', 'people');
const read = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
const json = (f) => JSON.parse(read(f));

beforeAll(() => { process.env.LENDER_OFFLINE = '1'; process.env.LENDER_LLM = 'false'; });

/** Offline fetcher: url -> fixture file or inline html (200), else 404. */
function fakeFetch(map) {
  return async (url) => {
    const key = Object.keys(map).find((k) => url.replace(/\/$/, '') === k.replace(/\/$/, ''));
    if (!key) return { status: 404, url, body: '' };
    const v = map[key];
    return { status: 200, url, body: v.startsWith('<') ? v : read(v) };
  };
}

describe('AAPL listing', () => {
  const lender = { company: 'Funded Capital, LLC', domain: 'fundedcapital.com', discoveredFrom: [{ source: 'aapl', url: 'https://aaplonline.com/directory/funded-capital-llc/' }, { source: 'biggerpockets', url: 'https://bp/x' }] };
  it('parses member, address, phone and website', () => {
    const d = parseAaplListing(read('aapl-funded-capital.html'), 'https://aaplonline.com/directory/funded-capital-llc/');
    expect(d).toMatchObject({ company: 'Funded Capital, LLC', member: 'Luis Fajardo', street: '100 N Biscayne Blvd, Suite 1210', city: 'Miami', state: 'FL', zip: '33132', phone: '305-857-5620', website: 'http://fundedcapital.com' });
    expect(d.serviceArea).toContain('TX');
    expect(aaplListingUrls(lender)).toEqual(['https://aaplonline.com/directory/funded-capital-llc/']);
  });
  it('ignores a listing whose website is another domain', async () => {
    const fetch = fakeFetch({ 'https://aaplonline.com/directory/funded-capital-llc/': 'aapl-funded-capital.html' });
    expect((await findAaplListing(lender, { fetch }))?.member).toBe('Luis Fajardo');
    expect(await findAaplListing({ ...lender, domain: 'other-lender.com' }, { fetch })).toBeNull();
  });
});

describe('lender location for the register', () => {
  it('parses Google profile addresses and site addresses', () => {
    expect(parseUsAddress('The Rivani Building, 1691 Michigan Ave Suite 445, Miami Beach, FL 33140, United States')).toMatchObject({ city: 'Miami Beach', state: 'FL', zip: '33140' });
    expect(parseUsAddress('somewhere')).toBeNull();
    expect(siteAddress([{ kind: 'contact', url: 'u', text: 'Visit us: 5926 Balcones Dr, Austin, TX 78731' }])).toMatchObject({ city: 'Austin', state: 'TX', zip: '78731' });
  });
  it('hq wins, then the Google profile, then AAPL, then the site', () => {
    expect(lenderLocation({ hq: { state: 'tx', city: 'Austin' } }).source).toBe('hq');
    expect(lenderLocation({ hq: {}, signals: { gbp: { address: '100 Biscayne Blvd, Miami, FL 33132, United States', url: 'g' } } })).toMatchObject({ state: 'FL', city: 'Miami', source: 'google_business_profile' });
    expect(lenderLocation({ hq: {} }, { aapl: { state: 'FL', city: 'Tampa', zip: '33634', url: 'a' } })).toMatchObject({ state: 'FL', source: 'aapl' });
    expect(lenderLocation({ hq: {} })).toBeNull();
  });
  it('findDecisionMaker reads the register when discovery left hq empty (state from the Google profile)', async () => {
    const siteMap = {
      'https://gtprivatelending.com/': 'gt-home.html',
      'https://gtprivatelending.com/about': 'gt-about.html',
      'https://gtprivatelending.com/contact': 'gt-contact.html',
      'https://www.bizprofile.net/fl/miami/gt-private-lending-llc': 'bizprofile-fl-gt-private-lending.html',
    };
    const search = async (q) => (q.includes('"Alexis Agopian"') && q.startsWith('site:') ? json('search-li-alexis-agopian.json') : []);
    const lender = { company: 'GT Private Lending', domain: 'gtprivatelending.com', website: 'https://gtprivatelending.com', hq: { city: null, state: null }, notes: [],
      signals: { gbp: { address: '1085 NW 62nd St, Miami, FL 33150, United States', url: 'https://maps.google.com/?cid=1' } } };
    await findDecisionMaker(lender, { fetch: fakeFetch(siteMap), search, llm: async () => null, skip: { sec: true } });
    expect(lender.decisionMaker).toMatchObject({ name: 'Alexis Agopian', confirmed: true });
    expect(lender.decisionMaker.sources.map((s) => s.source)).toContain('state_register_fl');
    expect(lender.hqFound).toMatchObject({ state: 'FL', city: 'Miami', source: 'google_business_profile' });
    expect(lender.hq).toEqual({ city: null, state: null }); // discovery's field untouched
  });
});

describe('third-party mentions (search family)', () => {
  const ctx = { names: ['Ruben Izgelov'], aliases: ['We Lend'], domain: 'welendllc.com' };
  it('cuts glued result titles and finds names with initials / nicknames', () => {
    expect(firstTitle('Alan Lane - Real Estate Investments | Asset Based ... - LinkedInPrivate Real Estate Lending in Austin')).toBe('Alan Lane - Real Estate Investments | Asset Based ... - LinkedIn');
    expect(nameOffsets('Meet Robert J. Smith, founder', 'Bob Smith')).toHaveLength(1);
    expect(nameOffsets('Robert Jones and Ann Smith', 'Robert Smith')).toHaveLength(0);
    expect(mentionQuote('Ruben Izgelov, CEO of We Lend, said', 'Ruben Izgelov', { aliases: ['We Lend'], label: 'welendllc' })).toMatch(/We Lend/);
  });
  it('keeps press pages, maps register mirrors to the register family, drops vendors / own site / socials / former roles', () => {
    const results = [
      { url: 'https://www.bizjournals.com/x', title: 'We Lend raises $50M', snippet: 'Ruben Izgelov, CEO of We Lend, said the fund ... Reach him at ruben@welendllc.com' },
      { url: 'https://www.bizapedia.com/ny/we-lend-llc.html', title: 'WE LEND LLC in Brooklyn, NY', snippet: 'Ruben Izgelov is the Managing Member of We Lend LLC.' },
      { url: 'https://www.zoominfo.com/p/Ruben-Izgelov/1', title: 'Ruben Izgelov - CEO - We Lend', snippet: 'Ruben Izgelov CEO at We Lend' },
      { url: 'https://www.zabasearch.com/people/ruben-izgelov/', title: 'Ruben Izgelov', snippet: 'Job History Ruben Izgelov CEO We Lend' },
      { url: 'https://www.welendllc.com/about', title: 'About We Lend', snippet: 'Ruben Izgelov, CEO & Founder of We Lend' },
      { url: 'https://www.facebook.com/welend', title: 'We Lend', snippet: 'Ruben Izgelov of We Lend' },
      { url: 'https://news.example.com/2', title: 'Old news', snippet: 'former We Lend executive Ruben Izgelov left' },
      { url: '/go/v1/abc', title: 'Ruben Izgelov We Lend', snippet: 'Ruben Izgelov of We Lend' },
      { url: 'https://www.linkedin.com/in/ruben-izgelov', title: 'Ruben Izgelov - We Lend | LinkedIn', snippet: '' },
    ];
    const j = judgeMentionResults(results, ctx);
    expect(j.mentions.map((m) => [m.url, m.source])).toEqual([
      ['https://www.bizjournals.com/x', 'search_mention'],
      ['https://www.bizapedia.com/ny/we-lend-llc.html', 'state_register_search'],
    ]);
    expect(j.emails).toEqual([{ value: 'ruben@welendllc.com', url: 'https://www.bizjournals.com/x' }]);
    expect(j.linkedinResults).toHaveLength(1);
  });
  it('confirms a website-only leader; never adds a person the site did not name', async () => {
    const siteMap = { 'https://www.welendllc.com/': '<html><body><a href="/about">About</a> We Lend</body></html>', 'https://www.welendllc.com/about': 'welend-about.html' };
    const search = async (q) => (q.startsWith('"Ruben Izgelov"')
      ? [{ url: 'https://www.bizjournals.com/x', title: 'We Lend raises $50M', snippet: 'Ruben Izgelov, CEO of We Lend, said ...' },
        { url: 'https://www.bizjournals.com/y', title: 'We Lend hires', snippet: 'Jane Newperson, President of We Lend' }]
      : []);
    const lender = { company: 'We Lend', domain: 'welendllc.com', website: 'https://www.welendllc.com', hq: { state: 'NY' }, notes: [] };
    await findDecisionMaker(lender, { fetch: fakeFetch(siteMap), search, llm: async () => null, skip: { sec: true, register: true } });
    expect(lender.decisionMaker).toMatchObject({ name: 'Ruben Izgelov', confirmed: true });
    expect(lender.decisionMaker.sources.map((s) => s.source).sort()).toEqual(['search_mention', 'website']);
    expect(lender.decisionMaker.sources.find((s) => s.source === 'search_mention')).toMatchObject({ detail: null, url: 'https://www.bizjournals.com/x' });
    expect(lender.people.some((p) => p.name === 'Jane Newperson')).toBe(false);
    expect(lender.mentions.hits).toHaveLength(1);
  });
  it('two equal "Principal"s confirmed only by web mentions stay a tie (blank)', () => {
    const l = { people: [] };
    for (const n of ['Eric Finkel', 'Mike Intern']) {
      addPersonEvidence(l, { name: n, title: 'Principal', source: 'website', url: 'w' });
      l.people.find((p) => p.name === n).sources.push({ source: 'search_mention', url: `https://news/${n}`, detail: null });
    }
    expect(recomputeDecisionMaker(l).decisionMaker).toBeNull();
    addPersonEvidence(l, { name: 'Mike Intern', title: 'Managing Member', source: 'state_register_fl', url: 'r' });
    expect(recomputeDecisionMaker(l).decisionMaker).toMatchObject({ name: 'Mike Intern', confirmed: true });
  });
  it('mention targets = the decision maker first', () => {
    const l = { people: [] };
    addPersonEvidence(l, { name: 'Ann Fox', title: 'Founder', source: 'website', url: 'w' });
    addPersonEvidence(l, { name: 'Bob Stone', title: 'President', source: 'website', url: 'w' });
    recomputeDecisionMaker(l);
    expect(mentionTargets(l)).toEqual(['Ann Fox']);
  });
});

describe('owner email: published addresses and honest labels', () => {
  const dm = { name: 'Michael Zuckerman' };
  it('initials count only when published and unique on the team', () => {
    expect(initialsOf('Darel I. Daik')).toEqual({ short: 'dd', long: 'did' });
    expect(emailBelongsTo('mz@matchpointlending.com', dm, [dm, { name: 'Jarrett Posner' }])).toBe(true);
    expect(emailBelongsTo('mz@matchpointlending.com', dm, [dm, { name: 'Mark Zane' }])).toBe(false);
    expect(emailBelongsTo('did@noblemortgage.com', { name: 'Darel I. Daik' }, [])).toBe(true);
  });
  it('drops escaped no-break-space artifacts', () => {
    const e = collectSiteEmails([{ url: 'u', kind: 'contact', html: '<p>u00a0sales@fundwithredrock.com sales@fundwithredrock.com</p>', text: 'u00a0sales@fundwithredrock.com sales@fundwithredrock.com' }], 'fundwithredrock.com');
    expect(e.map((x) => x.value)).toEqual(['sales@fundwithredrock.com']);
  });
  it('own-site address beats one seen on a third-party page; third-party is labelled published_web', () => {
    const c = ownerEmailCandidates({ dm, people: [dm], domain: 'matchpointlending.com', emails: [{ value: 'michael@matchpointlending.com', url: 'https://press/x', kind: 'web' }, { value: 'mz@matchpointlending.com', url: 'https://matchpointlending.com/contact' }] });
    expect(c.published.value).toBe('mz@matchpointlending.com');
    const w = ownerEmailCandidates({ dm, people: [dm], domain: 'matchpointlending.com', emails: [{ value: 'michael@matchpointlending.com', url: 'https://press/x', kind: 'web' }] });
    expect(decideOwnerEmail(w, { 'michael@matchpointlending.com': 'catch_all' }, 'smtp').email).toEqual({ value: 'michael@matchpointlending.com', status: 'catch_all', source: 'published_web', url: 'https://press/x' });
  });
  it('catch-all: never shows a pattern the server itself rejected', () => {
    const r = decideOwnerEmail({ published: null, format: null, candidates: ['a@x.com', 'b@x.com'] }, { 'a@x.com': 'invalid', 'b@x.com': 'catch_all' }, 'millionverifier');
    expect(r.email).toMatchObject({ value: 'b@x.com', status: 'catch_all', source: 'pattern-guess' });
  });
});

describe('owner phone + author page', () => {
  it('phone right after the name in a search quote', () => {
    expect(phoneNearName('For details contact Jane Doe at (305) 555-0100 or the office', 'Jane Doe').e164).toBe('+13055550100');
    expect(phoneNearName('Jane Doe, founder. Office (305) 555-0100 is open late and the team will answer', 'Jane Doe', 20)).toBeNull();
  });
  it('author links by slug, LinkedIn by slug', () => {
    const pages = [{ url: 'https://acme.com/', html: '<a href="/author/janedoe/">Jane</a><a href="/author/cody/">Cody</a><a href="https://other.com/author/jane-doe">x</a>' }];
    expect(authorLinks(pages, { name: 'Jane Doe' })).toEqual(['https://acme.com/author/janedoe/']);
    expect(authorLinkedIn('<a href="https://www.linkedin.com/in/jane-doe-12/">in</a><a href="https://www.linkedin.com/in/cody">x</a>', { name: 'Jane Doe' })).toBe('https://www.linkedin.com/in/jane-doe-12');
  });
  it('findContacts: author page email + LinkedIn, AAPL phone only when it is not the main line, research score set', async () => {
    const home = '<html><body><a href="/about">About</a> <a href="/author/jane-doe/">Jane Doe</a> Call (305) 555-0100</body></html>';
    const about = '<html><body><h2>Jane Doe</h2><p>Founder</p></body></html>';
    const author = '<html><body><h1>Jane Doe</h1><p>Jane Doe is the founder of Acme Lending. Email jane@acmelend.com</p><a href="https://www.linkedin.com/in/jane-doe/">LinkedIn</a></body></html>';
    const aapl = read('aapl-funded-capital.html').replace('Luis Fajardo', 'Jane Doe').replace('305-857-5620', '305-555-0199').replace('http://fundedcapital.com', 'https://acmelend.com');
    const fetch = fakeFetch({ 'https://acmelend.com/': home, 'https://acmelend.com/about': about, 'https://acmelend.com/author/jane-doe/': author, 'https://aaplonline.com/directory/acme/': aapl });
    const lender = () => ({
      company: 'Acme Lending', domain: 'acmelend.com', website: 'https://acmelend.com', hq: { state: 'FL' }, notes: [],
      discoveredFrom: [{ source: 'aapl', url: 'https://aaplonline.com/directory/acme/' }],
      decisionMaker: { name: 'Jane Doe', firstName: 'Jane', lastName: 'Doe', title: 'Founder', sources: [{ source: 'website', url: 'u' }, { source: 'aapl', url: 'a' }], confirmed: true },
      people: [{ name: 'Jane Doe', title: 'Founder', sources: [] }],
    });
    const smtp = async (d, emails) => Object.fromEntries(emails.map((e) => [e, 'catch_all']));
    const l = await findContacts(lender(), { fetch, smtp, skipSec: true });
    expect(l.contacts.owner.email).toEqual({ value: 'jane@acmelend.com', status: 'catch_all', source: 'published', url: 'https://acmelend.com/author/jane-doe/' });
    expect(l.linkedin.owner).toEqual({ url: 'https://www.linkedin.com/in/jane-doe', confidence: 'confirmed', source: 'website-author' });
    expect(l.contacts.owner.phone).toMatchObject({ e164: '+13055550199', source: 'aapl_listing', confidence: 'likely' });
    expect(l.contacts.business.phones.map((p) => p.source)).toEqual(['website', 'aapl']);
    expect(l.research.score).toBeGreaterThan(40);
    expect(l.research.missing).toContain('owner email verified');

    // Same number as the main line: not the owner's phone.
    const same = fakeFetch({ 'https://acmelend.com/': home, 'https://acmelend.com/about': about, 'https://aaplonline.com/directory/acme/': aapl.replace('305-555-0199', '305-555-0100') });
    const m = await findContacts(lender(), { fetch: same, smtp, skipSec: true, skipAuthor: true });
    expect(m.contacts.owner.phone).toBeNull();
  });
  it('keeps a Grok-published owner email across a contacts re-run (and verifies it)', async () => {
    const fetch = fakeFetch({ 'https://acmelend.com/': '<html><body>Acme Lending (305) 555-0100</body></html>' });
    const l = {
      company: 'Acme Lending', domain: 'acmelend.com', website: 'https://acmelend.com', hq: { state: 'FL' }, notes: [],
      decisionMaker: { name: 'Jane Doe', title: 'Founder', sources: [], confirmed: false }, people: [{ name: 'Jane Doe', title: 'Founder', sources: [] }],
      contacts: { owner: { email: { value: 'jdoe@acmelend.com', status: 'unknown', source: 'grok_published', url: 'https://news.example.com/a' }, phone: null } },
    };
    const smtp = async (d, emails) => Object.fromEntries(emails.map((e) => [e, e === 'jdoe@acmelend.com' ? 'verified' : 'invalid']));
    await findContacts(l, { fetch, smtp, skipSec: true });
    expect(l.contacts.owner.email).toEqual({ value: 'jdoe@acmelend.com', status: 'verified', source: 'grok_published', url: 'https://news.example.com/a' });
  });
});

describe('Grok second / third check item', () => {
  const web = { source: 'website', url: 'https://gulfcoastcap.com/about', detail: 'Founder' };
  const base = () => newLender({ company: 'Gulf Coast Capital', website: 'https://gulfcoastcap.com', hq: { city: 'Tampa', state: 'FL' },
    people: [{ name: 'Ann Fox', title: 'Founder', sources: [web] }],
    decisionMaker: { name: 'Ann Fox', firstName: 'Ann', lastName: 'Fox', title: 'Founder', sources: [web], confirmed: false } });

  it('job prompt carries the compact item template and the new checks', () => {
    const job = buildGrokJob([base()], { runId: '11111111-2222-3333-4444-555555555555' });
    expect(job.task).toContain(JSON.stringify(ITEM_TEMPLATE));
    expect(job.task).toMatch(/PUBLISHED estimate of monthly visits/);
    expect(job.task).toMatch(/DIFFERENT sites/);
    expect(grokPrompt(job).length).toBeLessThan(4000);
  });

  it('several source URLs (one grok family), owner socials, traffic estimate, research', () => {
    const l = base();
    const r = applyGrokItem(l, {
      ref: 'gulfcoastcap.com', decisionMakerName: 'Ann Fox', decisionMakerTitle: 'Founder & CEO', decisionMakerAgrees: true,
      decisionMakerSourceUrls: ['https://search.sunbiz.org/x', 'https://news.example.com/ann', 'not a url'],
      ownerXUrl: 'https://x.com/annfox', ownerInstagramUrl: 'https://www.instagram.com/annfox',
      trafficMonthlyVisits: [{ month: '2026-09', visits: '1,200' }, { month: '2026-11', visits: 900 }, { month: '2026-10', visits: 600 }, { month: '2026-08', visits: 5000 }, { month: 'bad', visits: 1 }],
      trafficSource: 'Similarweb', trafficSourceUrl: 'https://www.similarweb.com/website/gulfcoastcap.com/',
    }, { runId: 'r1' });
    expect(l.decisionMaker.confirmed).toBe(true);
    expect(ownerFamilies(l).sort()).toEqual(['grok', 'website']);
    expect(l.decisionMaker.sources.filter((s) => s.source === 'grok').map((s) => s.url)).toEqual(['https://search.sunbiz.org/x', 'https://news.example.com/ann']);
    expect(l.ownerSocials).toMatchObject({ x: 'https://x.com/annfox', instagram: 'https://www.instagram.com/annfox', source: 'grok' });
    expect(l.signals.traffic.grokEstimate).toEqual({ monthlyVisits3mAvg: 900, months: [{ month: '2026-11', visits: 900 }, { month: '2026-10', visits: 600 }, { month: '2026-09', visits: 1200 }], source: 'Similarweb', url: 'https://www.similarweb.com/website/gulfcoastcap.com/', note: 'estimate' });
    expect(r.applied).toEqual(expect.arrayContaining(['decisionMaker confirmed', 'ownerSocials.x', 'signals.traffic.grokEstimate']));
    expect(l.research.missing).not.toContain('owner confirmed by a 2nd source');
  });

  it('"agrees" without repeating the name confirms ours; traffic without a source URL is ignored', () => {
    const l = base();
    applyGrokItem(l, { ref: 'gulfcoastcap.com', decisionMakerAgrees: true, decisionMakerSourceUrl: 'https://news.example.com/ann', trafficMonthlyVisits: [{ month: '2026-11', visits: 10 }] });
    expect(l.decisionMaker.confirmed).toBe(true);
    expect(l.signals.traffic?.grokEstimate).toBeUndefined();
    expect(l.notes.join(' ')).toMatch(/traffic estimate given without a source page/);
    expect(trafficEstimate({ trafficMonthlyVisits: [], trafficSourceUrl: 'https://x.com' })).toBeNull();
  });

  it('a published owner email replaces our catch-all pattern guess (status unknown); the same address is marked published', () => {
    const a = base();
    a.contacts.owner.email = { value: 'ann@gulfcoastcap.com', status: 'catch_all', source: 'pattern-guess', url: null };
    applyGrokItem(a, { ref: 'gulfcoastcap.com', ownerEmail: 'afox@gulfcoastcap.com', ownerEmailSourceUrl: 'https://news.example.com/a' });
    expect(a.contacts.owner.email).toEqual({ value: 'afox@gulfcoastcap.com', status: 'unknown', source: 'grok_published', url: 'https://news.example.com/a' });
    const b = base();
    b.contacts.owner.email = { value: 'ann@gulfcoastcap.com', status: 'catch_all', source: 'pattern-guess', url: null };
    applyGrokItem(b, { ref: 'gulfcoastcap.com', ownerEmail: 'ann@gulfcoastcap.com', ownerEmailSourceUrl: 'https://news.example.com/a' });
    expect(b.contacts.owner.email).toEqual({ value: 'ann@gulfcoastcap.com', status: 'catch_all', source: 'grok_published', url: 'https://news.example.com/a' });
    const c = base();
    c.contacts.owner.email = { value: 'ann@gulfcoastcap.com', status: 'verified', source: 'published', url: 'https://gulfcoastcap.com' };
    applyGrokItem(c, { ref: 'gulfcoastcap.com', ownerEmail: 'other@gulfcoastcap.com', ownerEmailSourceUrl: 'https://news.example.com/a' });
    expect(c.contacts.owner.email.value).toBe('ann@gulfcoastcap.com');
    expect(c.notes.some((n) => /conflict: owner email/.test(n))).toBe(true);
  });
});

describe('research completeness', () => {
  it('empty record scores 0 and lists what is missing', () => {
    const r = researchCompleteness(newLender({ company: 'X' }));
    expect(r.score).toBe(0);
    expect(r.missing).toEqual(expect.arrayContaining(['owner name', 'owner email', 'owner phone', 'owner LinkedIn', 'business phone']));
  });
  it('a fully researched lead scores 100', () => {
    const l = newLender({ company: 'X', website: 'https://x.com' });
    l.decisionMaker = { name: 'Ann Fox', title: 'Founder', confirmed: true, sources: [{ source: 'website' }, { source: 'state_register_fl' }, { source: 'grok' }] };
    l.contacts.owner = { email: { value: 'ann@x.com', status: 'verified' }, phone: { value: '1', e164: '+1', source: 'website', confidence: 'confirmed' } };
    l.contacts.business = { emails: [{ value: 'info@x.com', status: 'verified' }], phones: [{ e164: '+1' }], whatsapp: [] };
    l.linkedin = { owner: { url: 'u', confidence: 'confirmed' }, company: { url: 'c', confidence: 'confirmed' } };
    l.ownerSocials = { x: 'https://x.com/ann' };
    l.socials.instagram = 'https://instagram.com/x';
    l.signals = { googleAds: { running: false }, traffic: { tier: 'low' }, gbpChecked: true };
    l.grok = { checkedAt: 'now' };
    expect(researchCompleteness(l)).toMatchObject({ score: 100, missing: [] });
    expect(applyResearch(l, 't')).toMatchObject({ score: 100, checkedAt: 't' });
  });
  it('partial credit: catch-all guess and likely LinkedIn', () => {
    const l = newLender({ company: 'X' });
    l.decisionMaker = { name: 'Ann Fox', title: 'Founder', confirmed: false, sources: [{ source: 'website' }] };
    l.contacts.owner.email = { value: 'ann@x.com', status: 'catch_all', source: 'pattern-guess' };
    l.linkedin.owner = { url: 'u', confidence: 'likely' };
    const r = researchCompleteness(l);
    expect(r.checks).toMatchObject({ ownerName: 17, ownerSecondSource: 0, ownerEmail: 4, ownerLinkedin: 6 });
    expect(r.missing).toEqual(expect.arrayContaining(['owner confirmed by a 2nd source', 'owner email verified', 'owner LinkedIn confirmed']));
  });
});
