// Deeper contact sources (sitemap pages, "@domain" web search, BiggerPockets profile), placeholder / nickname
// rules and the contacts research trail. Offline, with pages saved from real lender sites.
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { emailBelongsTo, isPlaceholderEmail, collectSiteEmails } from '../../src/lender/contacts/emails.js';
import { sitemapUrls, pickContactPages, loadSitemapPages } from '../../src/lender/contacts/sitemap.js';
import { snippetEmails, pagesToOpen, searchDomainEmails } from '../../src/lender/contacts/websearch.js';
import { profileResults, readProfile, findBiggerPocketsProfile } from '../../src/lender/contacts/biggerpockets.js';
import { findContacts, traceContactsSkipped } from '../../src/lender/contacts/index.js';
import { traceFor } from '../../src/lender/trace.js';
import { judgeMentionResults } from '../../src/lender/people/mentions.js';
import { pageText } from '../../src/extract.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'lender', 'contacts');
const read = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
const json = (f) => JSON.parse(read(f));
const fakeFetch = (map) => async (url) => {
  const k = Object.keys(map).find((x) => x.replace(/\/$/, '') === url.replace(/\/$/, ''));
  return k ? { status: 200, url, body: map[k] } : { status: 404, url, body: '' };
};

beforeAll(() => { process.env.LENDER_OFFLINE = '1'; process.env.LENDER_SMTP = 'off'; delete process.env.MILLIONVERIFIER_API_KEY; });

describe('email rules', () => {
  it('drops form placeholders and template addresses', () => {
    expect(isPlaceholderEmail('jane.doe@domuslg.com')).toBe(true);
    expect(isPlaceholderEmail('yourname@acme.com')).toBe(true);
    expect(isPlaceholderEmail('jsmith@gmail.com')).toBe(true);
    expect(isPlaceholderEmail('info@example.com')).toBe(true);
    expect(isPlaceholderEmail('jsmith@acmelend.com')).toBe(false); // could be a real John Smith on the lender domain
    expect(isPlaceholderEmail('geoff@srplending.com')).toBe(false);
    const pages = [{ url: 'https://acme.com/contact', html: '<p>Email: <a href="mailto:john.doe@acme.com">john.doe@acme.com</a> or loans@acme.com</p>', text: 'Email: john.doe@acme.com or loans@acme.com' }];
    expect(collectSiteEmails(pages, 'acme.com').map((e) => e.value)).toEqual(['loans@acme.com']);
  });
  it('a published shortened first name belongs to the owner when no one else shares it', () => {
    expect(emailBelongsTo('geoff@srplending.com', { name: 'Geoffrey Deckelbaum' }, [{ name: 'Geoffrey Deckelbaum' }, { name: 'Ann Lee' }])).toBe(true);
    expect(emailBelongsTo('geoff@srplending.com', { name: 'Geoffrey Deckelbaum' }, [{ name: 'Geoffrey Deckelbaum' }, { name: 'Geoffrey Hart' }])).toBe(false);
    expect(emailBelongsTo('geo@srplending.com', { name: 'Geoffrey Deckelbaum' }, [])).toBe(false); // too short
  });
});

describe('sitemap pages (apolloniaeq.com sitemaps)', () => {
  const files = {
    'https://apolloniaeq.com/sitemap.xml': read('apollonia-sitemap.xml'),
    'https://apolloniaeq.com/wp-sitemap-posts-page-1.xml': read('apollonia-sitemap-pages.xml'),
    'https://apolloniaeq.com/wp-sitemap-posts-ae_team-1.xml': read('apollonia-sitemap-team.xml'),
  };
  it('reads the index, team sub-sitemap first, skips article sitemaps', async () => {
    const seen = [];
    const fetch = async (url, o) => { seen.push(url); return fakeFetch(files)(url, o); };
    const r = await sitemapUrls('https://apolloniaeq.com/', { fetch });
    expect(r.status).toBe('ok');
    expect(r.urls).toContain('https://apolloniaeq.com/team/moses-suleymanov/');
    expect(r.urls).toContain('https://apolloniaeq.com/contact/');
    expect(seen.indexOf('https://apolloniaeq.com/wp-sitemap-posts-ae_team-1.xml')).toBeLessThan(seen.indexOf('https://apolloniaeq.com/wp-sitemap-posts-page-1.xml'));
    expect(seen.some((u) => /ae_article/.test(u))).toBe(false);
  });
  it('picks the owner bio page first, then people/contact pages, never pages already loaded', async () => {
    const { urls } = await sitemapUrls('https://apolloniaeq.com/', { fetch: fakeFetch(files) });
    const picked = pickContactPages(urls, { name: 'Moses Suleymanov' }, ['https://apolloniaeq.com/contact/']);
    expect(picked[0]).toBe('https://apolloniaeq.com/team/moses-suleymanov/');
    expect(picked).not.toContain('https://apolloniaeq.com/contact/');
    expect(picked).not.toContain('https://apolloniaeq.com/privacy-policy/');
  });
  it('a refused sitemap is reported as blocked, not worked around', async () => {
    const fetch = async (url) => ({ status: 403, url, body: '', error: 'refused' });
    const r = await loadSitemapPages({ website: 'https://acme.com' }, { home: { url: 'https://acme.com/' }, all: [] }, { name: 'Jane Doe' }, { fetch });
    expect(r.status).toBe('blocked');
  });
});

describe('"@domain" web search', () => {
  const results = json('search-at-crosbycapitalusa.json');
  it('keeps lender-domain addresses printed in snippets, with the result page', () => {
    const e = snippetEmails(results, 'crosbycapitalusa.com');
    expect(e.map((x) => x.value).sort()).toEqual(['lee@crosbycapitalusa.com', 'othmane@crosbycapitalusa.com', 'steve@crosbycapitalusa.com']);
    expect(e.every((x) => /^https:\/\//.test(x.url))).toBe(true);
  });
  it('people-stage mentions keep lender-domain addresses from LinkedIn post snippets (never fetched), not from vendors', () => {
    const j = judgeMentionResults([
      { url: 'https://www.linkedin.com/posts/steven-goldschmied-7587187_gps-capital', title: 'Steven Goldschmied on LinkedIn', snippet: 'GPS Capital is buying NPLs. Email steven@gpscapllc.com' },
      { url: 'https://rocketreach.co/gps-capital-email-format', title: 'GPS Capital email format', snippet: 'first@gpscapllc.com' },
    ], { names: ['Steven Goldschmied'], aliases: ['GPS Capital'], domain: 'gpscapllc.com' });
    expect(j.emails).toEqual([{ value: 'steven@gpscapllc.com', url: 'https://www.linkedin.com/posts/steven-goldschmied-7587187_gps-capital' }]);
    expect(j.linkedinResults).toHaveLength(1);
  });
  it('ignores vendor (email-format) sites and never opens LinkedIn, social or the lender itself', () => {
    const vendor = [{ url: 'https://rocketreach.co/acme-email-format', title: 'Acme email format', snippet: 'jane@acme.com' }];
    expect(snippetEmails(vendor, 'acme.com')).toEqual([]);
    expect(pagesToOpen(results, 'crosbycapitalusa.com')).toEqual([]);
    expect(pagesToOpen([{ url: 'https://www.prnewswire.com/news/x.html' }, { url: 'https://www.linkedin.com/in/x' }], 'acme.com')).toEqual(['https://www.prnewswire.com/news/x.html']);
  });
  it('reads an address and a phone next to the owner on an opened press release', async () => {
    const search = async (q) => (q.startsWith('"@') ? [{ url: 'https://www.prnewswire.com/news/acme.html', title: 'Acme Lending closes $50M', snippet: 'Acme Lending, a private lender...' }] : null);
    const fetch = fakeFetch({ 'https://www.prnewswire.com/news/acme.html': '<p>Media contact: Jane Doe, Founder, (305) 555-0142, jane@acmelend.com</p>' });
    const r = await searchDomainEmails({ domain: 'acmelend.com' }, { name: 'Jane Doe' }, { search, fetch });
    expect(r.emails).toEqual([{ value: 'jane@acmelend.com', url: 'https://www.prnewswire.com/news/acme.html', kind: 'web', how: 'page' }]);
    expect(r.phone).toMatchObject({ e164: '+13055550142', url: 'https://www.prnewswire.com/news/acme.html' });
    const none = await searchDomainEmails({ domain: 'acmelend.com' }, { name: 'Jane Doe' }, { search: async () => null });
    expect(none.status).toBe('failed');
    expect((await searchDomainEmails({ domain: 'acmelend.com' }, null, {})).status).toBe('skipped');
  });
});

describe('BiggerPockets profile (Brent Conrad, CR Lending)', () => {
  const lender = { company: 'CR Lending, LLC', domain: 'crlend.com' };
  const person = { name: 'Brent Conrad' };
  it('picks only /users/ results titled with the person', () => {
    expect(profileResults(json('search-bp-brent-conrad.json'), person)).toEqual(['https://www.biggerpockets.com/users/BrentC50']);
    expect(profileResults(json('search-bp-brent-conrad.json'), { name: 'Brent Conway' })).toEqual([]);
  });
  it('reads the phone of a profile that names the person and the lender; drops a namesake', () => {
    const html = read('bp-brent-conrad.html');
    const p = readProfile(html, 'https://www.biggerpockets.com/users/BrentC50', lender, person);
    expect(p.phones.map((x) => x.e164)).toEqual(['+12149125539']);
    expect(readProfile(html, 'u', { company: 'Sunrise Capital', domain: 'sunrisecap.com' }, person)).toBeNull();
  });
  it('end to end with stubs; blocked profile pages are skipped', async () => {
    const search = async () => json('search-bp-brent-conrad.json');
    const ok = await findBiggerPocketsProfile(lender, person, { search, fetch: fakeFetch({ 'https://www.biggerpockets.com/users/BrentC50': read('bp-brent-conrad.html') }) });
    expect(ok.status).toBe('found');
    const blocked = await findBiggerPocketsProfile(lender, person, { search, fetch: async (url) => ({ status: 403, url, body: '', error: 'refused' }) });
    expect(blocked.status).toBe('blocked');
  });
});

describe('findContacts: new layers and the research trail', () => {
  const smtp = async (d, emails) => Object.fromEntries(emails.map((e) => [e, 'catch_all']));

  it('owner direct line + email from a sitemap page (Express Capital "Book Max" page)', async () => {
    const home = '<html><body><a href="/about-us/">About</a> Express Capital Financing. Call (718) 285-0806. info@expresscapitalfinancing.com</body></html>';
    const fetch = fakeFetch({
      'https://expresscapitalfinancing.com/': home,
      'https://expresscapitalfinancing.com/about-us': '<html><body><h1>About</h1><p>Max Chera, Managing Partner. Express Capital Financing lends to investors.</p></body></html>',
      'https://expresscapitalfinancing.com/sitemap.xml': '<?xml version="1.0"?><urlset><url><loc>https://expresscapitalfinancing.com/podcast/book-max-chera/</loc></url><url><loc>https://expresscapitalfinancing.com/blog/x/</loc></url></urlset>',
      'https://expresscapitalfinancing.com/podcast/book-max-chera/': read('express-book-max-chera.html'),
    });
    const l = {
      company: 'Express Capital Financing', domain: 'expresscapitalfinancing.com', website: 'https://expresscapitalfinancing.com', notes: [],
      decisionMaker: { name: 'Max Chera', firstName: 'Max', lastName: 'Chera', title: 'Managing Partner', sources: [], confirmed: true },
      people: [{ name: 'Max Chera', title: 'Managing Partner', sources: [] }],
    };
    await findContacts(l, { fetch, smtp, skipSec: true, skipAapl: true, search: null });
    expect(l.contacts.owner.phone).toMatchObject({ e164: '+16466044941', source: 'website', confidence: 'confirmed', url: 'https://expresscapitalfinancing.com/podcast/book-max-chera/' });
    expect(l.contacts.owner.email).toMatchObject({ value: 'max@expresscapitalfinancing.com', source: 'published', url: 'https://expresscapitalfinancing.com/podcast/book-max-chera/' });

    // The trail: every layer in order, ending with a final answer per field.
    const oe = traceFor(l, 'owner_email');
    expect(oe.map((e) => e.layer)).toEqual([
      'Lender website (home, about/team, contact pages)', 'Author page on the lender blog', 'Lender sitemap pages (owner bio, staff, contact)',
      'Search results seen by the people stage', 'Web search "@domain" (press, directories, podcasts)', 'BiggerPockets profile',
      'SMTP mailbox check', 'Final answer',
    ]);
    expect(oe.map((e) => e.result)).toEqual(['none', 'none', 'found', 'skipped', 'skipped', 'skipped', 'none', 'found']);
    expect(oe[2].url).toBe('https://expresscapitalfinancing.com/podcast/book-max-chera/');
    expect(oe.at(-1).detail).toMatch(/max@expresscapitalfinancing\.com/);
    const op = traceFor(l, 'owner_phone');
    expect(op[0]).toMatchObject({ layer: 'Owner card on the lender team/contact pages', result: 'none' });
    expect(op[1]).toMatchObject({ layer: 'Lender sitemap pages (owner bio, staff, contact)', result: 'found', tool: 'HTTP fetch (cached)' });
    expect(op.at(-1)).toMatchObject({ layer: 'Final answer', result: 'found' });
    for (const f of ['business_email', 'business_phone', 'company_linkedin', 'owner_linkedin', 'socials']) expect(traceFor(l, f).at(-1).layer).toBe('Final answer');
    expect(traceFor(l, 'business_phone').at(-1).detail).toMatch(/\(718\) 285-0806/);
    expect(l.trace.every((e) => e.stage === 'contacts')).toBe(true);

    // A re-run replaces the stage's old events instead of piling them up.
    const n = l.trace.length;
    await findContacts(l, { fetch, smtp, skipSec: true, skipAapl: true, search: null });
    expect(l.trace.length).toBe(n);
  });

  it('owner phone from the owner\'s BiggerPockets profile, not the main line; pattern guesses are traced as rejected', async () => {
    const fetch = fakeFetch({
      'https://crlend.com/': '<html><body>CR Lending - hard money in Texas. Call (800) 448-6030. info@crlend.com</body></html>',
      'https://www.biggerpockets.com/users/BrentC50': read('bp-brent-conrad.html'),
    });
    const search = async (q) => (q.startsWith('site:biggerpockets.com') ? json('search-bp-brent-conrad.json') : null);
    const l = {
      company: 'CR Lending, LLC', domain: 'crlend.com', website: 'https://crlend.com', notes: [],
      decisionMaker: { name: 'Brent Conrad', firstName: 'Brent', lastName: 'Conrad', title: 'Founder And CEO', sources: [], confirmed: true },
      people: [{ name: 'Brent Conrad', title: 'Founder And CEO', sources: [] }],
    };
    await findContacts(l, { fetch, smtp, search, skipSec: true, skipAapl: true });
    expect(l.contacts.owner.phone).toMatchObject({ e164: '+12149125539', source: 'biggerpockets_profile', confidence: 'confirmed', url: 'https://www.biggerpockets.com/users/BrentC50' });
    expect(l.contacts.owner.email).toBeNull();
    const oe = traceFor(l, 'owner_email');
    expect(oe.find((e) => e.layer === 'SMTP mailbox check')).toMatchObject({ result: 'rejected', detail: 'catch-all domain, mailbox cannot be confirmed' });
    expect(oe.find((e) => /Name patterns/.test(e.layer))).toMatchObject({ result: 'rejected' });
    expect(oe.find((e) => /Name patterns/.test(e.layer)).detail).toMatch(/^pattern guess - not published/);
    expect(oe.find((e) => /^Web search/.test(e.layer)).result).toBe('failed');
    expect(oe.at(-1)).toMatchObject({ layer: 'Final answer', result: 'none' });
    expect(oe.at(-1).detail).toMatch(/catch-all/);
    expect(traceFor(l, 'owner_phone').find((e) => e.layer === 'BiggerPockets profile')).toMatchObject({ result: 'found', url: 'https://www.biggerpockets.com/users/BrentC50' });
  });

  it('no decision maker / skipped lenders leave an explicit trail', async () => {
    const l = { company: 'Acme', domain: 'acme.com', website: 'https://acme.com', notes: [] };
    await findContacts(l, { fetch: fakeFetch({ 'https://acme.com/': '<html><body>Acme Lending (305) 555-0100</body></html>' }), skipSec: true, skipAapl: true, search: null });
    expect(traceFor(l, 'owner_email')[0]).toMatchObject({ layer: 'Owner contact search', result: 'skipped', detail: 'no decision maker yet' });
    expect(traceFor(l, 'owner_email').at(-1)).toMatchObject({ result: 'none' });
    const c = { trace: [{ stage: 'people', field: 'owner', layer: 'x', result: 'none' }] };
    traceContactsSkipped(c, 'not searched: lender already graded C');
    expect(traceFor(c, 'owner_email')).toEqual([expect.objectContaining({ result: 'skipped', detail: 'not searched: lender already graded C' })]);
    expect(c.trace[0].stage).toBe('people'); // other stages' events kept
  });
});

it('fixture sanity: the saved booking page prints the direct line', () => {
  expect(pageText(read('express-book-max-chera.html'))).toMatch(/Direct: \(646\) 604-4941/);
});
