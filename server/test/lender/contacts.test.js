import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import { patternOf, applyPattern, emailBelongsTo, learnFormat, ownerEmailCandidates, collectSiteEmails, guessList } from '../../src/lender/contacts/emails.js';
import { mapMillionVerifier, millionVerify, verifyCandidates } from '../../src/lender/contacts/verify.js';
import { phonesInText, telLinks, parseVcard, ownerPhoneFromPages, toPhone } from '../../src/lender/contacts/phones.js';
import { cleanSocial, collectSocials } from '../../src/lender/contacts/socials.js';
import { decideOwnerEmail, findContacts } from '../../src/lender/contacts/index.js';
import { pageText } from '../../src/extract.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'lender', 'people');
const read = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
const page = (html, url, kind = 'team') => ({ html, url, kind, text: pageText(html) });

beforeAll(() => { process.env.LENDER_OFFLINE = '1'; process.env.LENDER_SMTP = 'off'; delete process.env.MILLIONVERIFIER_API_KEY; });

describe('owner email candidates', () => {
  const people = [{ name: 'John Smith' }, { name: 'Jane Doe' }, { name: 'John Carter' }];
  it('recognises patterns', () => {
    expect(patternOf('jane.doe@acme.com', 'Jane Doe')).toBe('first.last');
    expect(patternOf('jdoe@acme.com', 'Jane Doe')).toBe('flast');
    expect(applyPattern('flast', 'John Smith', 'acme.com')).toBe('jsmith@acme.com');
    expect(guessList('John Smith', 'acme.com')[0]).toBe('john@acme.com');
  });
  it('first-name-only addresses belong to a person only when the first name is unique', () => {
    expect(emailBelongsTo('jane@acme.com', { name: 'Jane Doe' }, people)).toBe(true);
    expect(emailBelongsTo('john@acme.com', { name: 'John Smith' }, people)).toBe(false); // two Johns
    expect(emailBelongsTo('bob.smith@acme.com', { name: 'Robert Smith' }, [])).toBe(true);
    expect(emailBelongsTo('info@acme.com', { name: 'Jane Doe' }, people)).toBe(false);
  });
  it('learns the company format from another person and applies it', () => {
    const emails = [{ value: 'jane.doe@acme.com' }, { value: 'info@acme.com' }];
    expect(learnFormat(emails, people, 'acme.com', 'John Smith')).toBe('first.last');
    const c = ownerEmailCandidates({ dm: { name: 'John Smith' }, people, emails, domain: 'acme.com' });
    expect(c.published).toBeNull();
    expect(c.format).toBe('first.last');
    expect(c.candidates[0]).toBe('john.smith@acme.com');
  });
  it('a published address wins', () => {
    const c = ownerEmailCandidates({ dm: { name: 'Jane Doe' }, people, emails: [{ value: 'jdoe@acme.com', url: 'https://acme.com/team' }], domain: 'acme.com' });
    expect(c.published).toEqual({ value: 'jdoe@acme.com', url: 'https://acme.com/team' });
  });
  it('keeps only owned-domain and freemail addresses from pages', () => {
    const p = page('<a href="mailto:info@acme.com">x</a> web by hello@agency.io and owner@gmail.com', 'https://acme.com/');
    expect(collectSiteEmails([p], 'acme.com').map((e) => e.value)).toEqual(['info@acme.com', 'owner@gmail.com']);
  });
});

describe('owner email status (never a guess presented as found)', () => {
  const guess = { published: null, format: null, candidates: ['john@acme.com', 'john.smith@acme.com'] };
  it('unchecked pattern -> guess', () => {
    expect(decideOwnerEmail(guess, {}, null).email).toEqual({ value: 'john@acme.com', status: 'guess', source: 'pattern-guess', url: null });
  });
  it('verified pattern -> verified with the address that passed', () => {
    expect(decideOwnerEmail(guess, { 'john@acme.com': 'invalid', 'john.smith@acme.com': 'verified' }, 'smtp').email)
      .toEqual(expect.objectContaining({ value: 'john.smith@acme.com', status: 'verified', source: 'pattern-guess+smtp' }));
  });
  it('catch-all domain -> catch_all', () => {
    expect(decideOwnerEmail(guess, { 'john@acme.com': 'catch_all' }, 'millionverifier').email.status).toBe('catch_all');
  });
  it('all rejected -> no email', () => {
    const r = decideOwnerEmail(guess, { 'john@acme.com': 'invalid', 'john.smith@acme.com': 'invalid' }, 'smtp');
    expect(r.email).toBeNull();
    expect(r.note).toMatch(/no mailbox/);
  });
  it('published but unchecked -> unknown, keeps the page url', () => {
    const r = decideOwnerEmail({ published: { value: 'jdoe@acme.com', url: 'u' }, format: null, candidates: ['jdoe@acme.com'] }, {}, null);
    expect(r.email).toEqual({ value: 'jdoe@acme.com', status: 'unknown', source: 'published', url: 'u' });
  });
});

describe('verification chain', () => {
  it('maps MillionVerifier results', () => {
    expect(mapMillionVerifier({ result: 'ok' })).toBe('verified');
    expect(mapMillionVerifier({ result: 'catch_all' })).toBe('catch_all');
    expect(mapMillionVerifier({ result: 'disposable' })).toBe('invalid');
    expect(mapMillionVerifier({ result: 'error', error: 'apikey' })).toBe('unknown');
  });
  it('returns unknown without a key and never calls the API', async () => {
    let called = false;
    expect(await millionVerify('a@b.com', { apiKey: '', fetchImpl: async () => { called = true; } })).toBe('unknown');
    expect(called).toBe(false);
  });
  it('calls the documented single-verify endpoint with a key', async () => {
    let seen = null;
    const fetchImpl = async (url) => { seen = url; return { ok: true, json: async () => ({ result: 'ok' }) }; };
    expect(await millionVerify(`t${Date.now()}@example-lender.test`, { apiKey: 'k', fetchImpl })).toBe('verified');
    expect(seen).toMatch(/^https:\/\/api\.millionverifier\.com\/api\/v3\/\?api=k&email=.+&timeout=10$/);
  });
  it('stops at the first verified address', async () => {
    const calls = [];
    const mv = async (e) => { calls.push(e); return e.startsWith('john.smith') ? 'verified' : 'invalid'; };
    const r = await verifyCandidates('acme.com', ['john@acme.com', 'john.smith@acme.com', 'jsmith@acme.com'], { mv });
    expect(r.method).toBe('millionverifier');
    expect(calls).toEqual(['john@acme.com', 'john.smith@acme.com']);
  });
  it('no key and SMTP off -> no method', async () => {
    expect((await verifyCandidates('acme.com', ['john@acme.com'])).method).toBeNull();
  });
});

describe('phones', () => {
  it('drops fax numbers and types US numbers', () => {
    const p = phonesInText('Office: (305) 555-0142 Fax: (305) 555-0199 Toll free 1-800-555-0100');
    expect(p.map((x) => x.e164)).not.toContain('+13055550199');
    expect(p.find((x) => x.e164 === '+18005550100').type).toBe('toll_free');
  });
  it('reads tel links but skips fax links', () => {
    const $ = cheerio.load('<a href="tel:+13055550142">Call</a><a href="tel:+13055550199">Fax</a>');
    expect(telLinks($).map((x) => x.e164)).toEqual(['+13055550142']);
  });
  it('owner phone comes from the owner card, not the main line', () => {
    const html = `<div class="m"><h3>Carlos Mendez</h3><p>Founder</p><p>Direct: (305) 555-0177</p></div>
      <div class="m"><h3>Lisa Monroe</h3><p>Loan Officer</p><p>(305) 555-0188</p></div><footer>(305) 555-0142</footer>`;
    const people = [{ name: 'Carlos Mendez' }, { name: 'Lisa Monroe' }];
    const ph = ownerPhoneFromPages([page(html, 'https://acme.test/team')], { name: 'Carlos Mendez' }, people, ['+13055550142']);
    expect(ph).toEqual(expect.objectContaining({ e164: '+13055550177', source: 'website' }));
    expect(ownerPhoneFromPages([page(html, 'u')], { name: 'Nora Bell' }, people, [])).toBeNull();
  });
  it('"call John at" sentences', () => {
    const p = page('<p>Questions? Call John directly at 512-555-0133 any time.</p>', 'u');
    expect(ownerPhoneFromPages([p], { name: 'John Carver' }, [], []).e164).toBe('+15125550133');
  });
  it('parses vCards', () => {
    const v = parseVcard('BEGIN:VCARD\nVERSION:3.0\nFN:Carlos Mendez\nTEL;TYPE=CELL:+1 305 555 0177\nTEL;TYPE=FAX:+1 305 555 0199\nEMAIL:carlos@acme.test\nEND:VCARD');
    expect(v.name).toBe('Carlos Mendez');
    expect(v.phones).toEqual([expect.objectContaining({ e164: '+13055550177', kind: 'cell' })]);
    expect(toPhone('12')).toBeNull();
  });
});

describe('socials', () => {
  it('drops share buttons and platform/builder default links', () => {
    expect(cleanSocial('facebook', 'https://www.facebook.com/sharer/sharer.php?u=x')).toBeNull();
    expect(cleanSocial('facebook', 'https://facebook.com/wix')).toBeNull();
    expect(cleanSocial('x', 'https://twitter.com/intent/tweet?text=x')).toBeNull();
    expect(cleanSocial('x', 'https://twitter.com/AcmeLending')).toBe('https://x.com/AcmeLending');
    expect(cleanSocial('instagram', 'https://instagram.com/p/abc123')).toBeNull();
    expect(cleanSocial('youtube', 'https://www.youtube.com/@acmelending')).toBe('https://www.youtube.com/@acmelending');
  });
  it('collects socials from a real page and ignores share widgets', () => {
    const s = collectSocials([page(read('gt-home.html'), 'https://gtprivatelending.com/', 'home')]);
    expect(s.socials.instagram).toBe('https://www.instagram.com/gtprivatelending');
    const share = collectSocials([page('<div class="share-buttons"><a href="https://facebook.com/acmelending">f</a></div><footer><a href="https://www.linkedin.com/company/acme-lending/">in</a></footer>', 'u', 'home')]);
    expect(share.socials.facebook).toBeNull();
    expect(share.linkedinCompany).toBe('https://www.linkedin.com/company/acme-lending');
  });
});

describe('findContacts (offline, real fixtures)', () => {
  const files = { 'https://gtprivatelending.com/': 'gt-home.html', 'https://gtprivatelending.com/about': 'gt-about.html', 'https://gtprivatelending.com/contact': 'gt-contact.html' };
  const fetch = async (url) => {
    const k = Object.keys(files).find((x) => x.replace(/\/$/, '') === url.replace(/\/$/, ''));
    return k ? { status: 200, url, body: read(files[k]) } : { status: 404, url, body: '' };
  };
  const lender = () => ({
    company: 'GT Private Lending', domain: 'gtprivatelending.com', website: 'https://gtprivatelending.com', hq: { city: 'Miami', state: 'FL' }, notes: [],
    decisionMaker: { name: 'Alexis Agopian', firstName: 'Alexis', lastName: 'Agopian', title: 'Authorized Member', sources: [], confirmed: true },
    people: [{ name: 'Alexis Agopian', title: 'Authorized Member', sources: [] }],
  });

  it('catch-all domain: owner email stays a labelled guess', async () => {
    const smtp = async (domain, emails) => Object.fromEntries(emails.map((e) => [e, 'catch_all']));
    const l = await findContacts(lender(), { fetch, smtp, skipSec: true });
    expect(l.contacts.owner.email).toEqual({ value: 'alexis@gtprivatelending.com', status: 'catch_all', source: 'pattern-guess', url: null });
    expect(l.contacts.business.emails).toEqual([expect.objectContaining({ value: 'info@gtprivatelending.com', source: 'website', status: 'catch_all' })]);
    expect(l.socials.instagram).toBe('https://www.instagram.com/gtprivatelending');
    expect(l.stages.contacts).toBeTruthy();
  });

  it('no verification available: status guess, with a note', async () => {
    const l = await findContacts(lender(), { fetch, skipSec: true });
    expect(l.contacts.owner.email.status).toBe('guess');
    expect(l.notes.join(' ')).toMatch(/not verifiable/);
  });

  it('a server that rejects the lender\'s own published address is not trusted', async () => {
    const seen = [];
    const smtp = async (domain, emails) => { seen.push(...emails); return Object.fromEntries(emails.map((e) => [e, 'invalid'])); };
    const l = await findContacts(lender(), { fetch, smtp, skipSec: true });
    expect(seen).toContain('info@gtprivatelending.com'); // probed as a control
    expect(l.contacts.owner.email).toEqual(expect.objectContaining({ value: 'alexis@gtprivatelending.com', status: 'guess' }));
    expect(l.contacts.business.emails[0].status).toBe('unknown');
    expect(l.notes.join(' ')).toMatch(/rejected addresses the lender publishes/);
  });

  it('verified by SMTP only when the mailbox answers on a non-catch-all domain', async () => {
    const smtp = async (domain, emails) => Object.fromEntries(emails.map((e) => [e, e === 'alexis.agopian@gtprivatelending.com' ? 'verified' : 'invalid']));
    const l = await findContacts(lender(), { fetch, smtp, skipSec: true });
    expect(l.contacts.owner.email).toEqual(expect.objectContaining({ value: 'alexis.agopian@gtprivatelending.com', status: 'verified' }));
  });
});
