// Business phones from the lender's own site: JS-built pages (rendered only when the plain HTML shows
// nothing), the usual /contact paths, schema.org telephone, numbers split across elements, cell labels,
// fax / agency numbers dropped, robots.txt obeyed. Offline: pages are small copies of real site layouts.
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import { phonesInText, telLinks, schemaPhones, pagePhones, collectSitePhones, toPhone } from '../../src/lender/contacts/phones.js';
import { loadLenderSite } from '../../src/lender/people/site.js';
import { findContacts } from '../../src/lender/contacts/index.js';
import { traceFor } from '../../src/lender/trace.js';
import { pageText } from '../../src/extract.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'lender', 'contacts');
const read = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
const fakeFetch = (map, seen = []) => async (url) => {
  seen.push(url);
  const k = Object.keys(map).find((x) => x.replace(/\/$/, '') === url.replace(/\/$/, ''));
  return k ? { status: 200, url, body: map[k] } : { status: 404, url, body: '' };
};
const fakeRender = (map, seen = []) => async (url) => {
  seen.push(url);
  const k = Object.keys(map).find((x) => x.replace(/\/$/, '') === url.replace(/\/$/, ''));
  return k ? { url, html: map[k] } : { url, html: '' };
};
const e164s = (list) => list.map((p) => p.e164);

beforeAll(() => { process.env.LENDER_OFFLINE = '1'; process.env.LENDER_SMTP = 'off'; delete process.env.MILLIONVERIFIER_API_KEY; });

describe('phone extraction rules', () => {
  it('joins numbers split across elements; drops fax and the web agency credit', () => {
    const text = pageText(read('js-shell-rendered.html'));
    const p = phonesInText(text);
    expect(e164s(p)).toEqual(['+15135550148']);
  });
  it('type: mobile only when the page says cell / mobile / text; toll-free from the number; else unknown', () => {
    const p = phonesInText('Office: 512-555-0140. Cell: 512-555-0141. Call or text 512-555-0142 (cell). Toll free 1-800-555-0100');
    expect(p.map((x) => [x.e164, x.type])).toEqual([['+15125550140', 'unknown'], ['+15125550141', 'mobile'], ['+15125550142', 'mobile'], ['+18005550100', 'toll_free']]);
    const $ = cheerio.load('<p>Text us: <a href="tel:5125550143">512-555-0143</a></p><a href="tel:5125550144">Main office</a>');
    expect(telLinks($).map((x) => [x.e164, x.type])).toEqual([['+15125550143', 'mobile'], ['+15125550144', 'unknown']]);
    expect(toPhone('512-555-0145').type).toBe('unknown');
  });
  it('regulator / hotline numbers are not the lender\'s', () => {
    expect(e164s(phonesInText('Questions? 615-555-0101. Consumer complaints: Department of Financial Institutions 615-555-0102'))).toEqual(['+16155550101']);
  });
  it('schema.org telephone of the business only (not people, reviews or other companies)', () => {
    const $ = cheerio.load(read('schema-phone-home.html'));
    expect(e164s(schemaPhones($, 'https://riverbendlending.test/'))).toEqual(['+16155550133', '+16155550134']);
    expect(pagePhones({ html: read('schema-phone-home.html'), url: 'https://riverbendlending.test/' })[0]).toMatchObject({ e164: '+16155550133', how: 'schema' });
    const micro = cheerio.load('<div itemscope itemtype="https://schema.org/LocalBusiness"><span itemprop="telephone">(615) 555-0135</span></div><div itemscope itemtype="https://schema.org/Person"><span itemprop="telephone">615-555-0136</span></div>');
    expect(e164s(schemaPhones(micro, 'https://x.test/'))).toEqual(['+16155550135']);
  });
  it('a page that lists many numbers (a directory) only gives its header / footer numbers', () => {
    const rows = Array.from({ length: 10 }, (_, i) => `<li>Partner ${i}: (404) 555-01${String(10 + i)}</li>`).join('');
    const html = `<html><body><header>Call (404) 555-0100</header><ul>${rows}</ul><footer>Atlanta</footer></body></html>`;
    expect(e164s(pagePhones({ html, url: 'https://x.test/' }))).toEqual(['+14045550100']);
  });
});

describe('site loader: JS-built pages, /contact paths, robots.txt', () => {
  it('renders an empty JS shell (once) and reads the rendered page', async () => {
    const renders = [];
    const site = await loadLenderSite({ website: 'https://premierlending.test' }, {
      fetch: fakeFetch({ 'https://premierlending.test/': read('js-shell.html'), 'https://premierlending.test/contact': read('js-shell.html'), 'https://premierlending.test/about': read('js-shell.html') }),
      renderPage: fakeRender({ 'https://premierlending.test/': read('js-shell-rendered.html') }, renders),
    });
    expect(site.home.rendered).toBe(true);
    expect(e164s(collectSitePhones(site.all))).toEqual(['+15135550148']);
    expect(renders.length).toBeLessThanOrEqual(3); // render budget per site
  });

  it('no contact link in the menu: tries /contact-us then /contact', async () => {
    const home = `<html><body><h1>Oak Bridge Capital</h1><p>${'Short-term bridge loans for investors. '.repeat(12)}</p></body></html>`;
    const seen = [];
    const site = await loadLenderSite({ website: 'https://oakbridge.test' }, {
      fetch: fakeFetch({ 'https://oakbridge.test/': home, 'https://oakbridge.test/contact': `<html><body>${'Reach our team. '.repeat(25)} Phone: 216-555-0160</body></html>` }, seen),
    });
    expect(seen).toContain('https://oakbridge.test/contact-us');
    expect(site.contact[0]).toMatchObject({ url: 'https://oakbridge.test/contact', probed: true });
    expect(e164s(collectSitePhones(site.all))).toEqual(['+12165550160']);
  });

  it('robots.txt: a disallowed site is not fetched; a disallowed path is skipped', async () => {
    const seen = [];
    const none = await loadLenderSite({ website: 'https://private.test' }, { fetch: fakeFetch({ 'https://private.test/robots.txt': 'User-agent: *\nDisallow: /', 'https://private.test/': '<html>x</html>' }, seen) });
    expect(none.home).toBeNull();
    expect(none.error).toMatch(/robots\.txt/);
    expect(seen).not.toContain('https://private.test/');
    const seen2 = [];
    const home = `<html><body><p>${'Private money for investors. '.repeat(15)}</p></body></html>`;
    await loadLenderSite({ website: 'https://partly.test' }, { fetch: fakeFetch({ 'https://partly.test/robots.txt': 'User-agent: *\nDisallow: /contact-us', 'https://partly.test/': home }, seen2) });
    expect(seen2).not.toContain('https://partly.test/contact-us');
    expect(seen2).toContain('https://partly.test/contact');
  });
});

describe('findContacts: business phone layers', () => {
  const summitHome = `<html><body><nav><a href="/">Home</a><a href="/about-us">About Us</a><a href="/contact">Contact</a></nav>
    <h1>Summit Private Capital</h1><p>${'Summit Private Capital funds fix and flip and bridge loans for investors in Ohio. '.repeat(6)}</p>
    <p>info@summitprivatecapital.test</p></body></html>`;
  const lender = () => ({ company: 'Summit Private Capital', domain: 'summitprivatecapital.test', website: 'https://summitprivatecapital.test', notes: [] });
  const fetch = fakeFetch({ 'https://summitprivatecapital.test/': summitHome, 'https://summitprivatecapital.test/contact': read('builder-contact-static.html') });

  it('builder site whose contact block is built by JavaScript: rendered contact page gives the phone', async () => {
    const renders = [];
    const l = lender();
    await findContacts(l, { fetch, renderPage: fakeRender({ 'https://summitprivatecapital.test/contact': read('builder-contact-rendered.html') }, renders), skipSec: true, skipAapl: true, search: null, smtp: async () => ({}) });
    expect(l.contacts.business.phones.map((p) => [p.e164, p.type])).toEqual([['+15135550171', 'unknown'], ['+15135550172', 'mobile']]);
    expect(renders[0]).toBe('https://summitprivatecapital.test/contact');
    const steps = traceFor(l, 'business_phone');
    const site = steps.find((s) => s.layer === 'Lender website (home, about/team, contact pages)');
    const rendered = steps.find((s) => /^Rendered pages/.test(s.layer));
    // Either the thin contact page was rendered while loading the site, or by the render layer: never both.
    expect([site.result, rendered.result]).toContain('found');
    expect(steps.at(-1)).toMatchObject({ layer: 'Final answer', result: 'found' });
    // The phone is decided before the slow email / owner layers run.
    const first = (f) => l.trace.findIndex((e) => e.field === f);
    expect(first('business_phone')).toBeLessThan(first('business_email'));
  });

  it('offline run without a browser: the render layer says so', async () => {
    const l = lender();
    await findContacts(l, { fetch, skipSec: true, skipAapl: true, search: null, smtp: async () => ({}) });
    expect(l.contacts.business.phones).toEqual([]);
    expect(traceFor(l, 'business_phone').find((s) => /^Rendered pages/.test(s.layer))).toMatchObject({ result: 'skipped', detail: 'browser rendering off for this run' });
    expect(traceFor(l, 'business_phone').find((s) => s.layer === 'Lender website (home, about/team, contact pages)').detail).toMatch(/no phone number \(tel link, schema\.org or text\)/);
  });
});

describe('phones the signals stage already read', () => {
  const site = { reachable: true, phones: [
    { e164: '+18012100144', display: '(801) 210-0144', type: 'unknown', source: 'text', url: 'https://www.cedarline.test/' },
    { e164: '+18884453547', display: '+1 888 445 3547', source: 'tel-link', url: 'https://www.surepoint.test/' }, // older record: tel link kept
    { e164: '+15025559000', display: '+1 502 555 9000', source: 'text', url: 'https://www.surepoint.test/' }, // older record, plain text: not trusted (no fax check then)
  ] };
  it('new-format numbers and old tel links are kept; old text numbers are not', async () => {
    const { signalsSitePhones } = await import('../../src/lender/contacts/index.js');
    expect(signalsSitePhones({ signals: { site } }).map((p) => [p.e164, p.type])).toEqual([['+18012100144', 'unknown'], ['+18884453547', 'toll_free']]);
  });
  it('a lead not searched (graded C) still keeps the site number', async () => {
    const { traceContactsSkipped } = await import('../../src/lender/contacts/index.js');
    const l = { signals: { site } };
    traceContactsSkipped(l, 'not searched: lender already graded C (big lender)');
    expect(l.contacts.business.phones.map((p) => p.e164)).toEqual(['+18012100144', '+18884453547']);
    expect(traceFor(l, 'business_phone').map((e) => e.result)).toEqual(['skipped', 'found', 'found']);
  });
});
