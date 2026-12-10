import { describe, it, expect } from 'vitest';
import * as cheerio from 'cheerio';
import {
  extractEmails, cleanEmail, decodeCfEmail, deobfuscate, isGenericEmail, extractPhones, extractWhatsApp,
  extractSocials, extractPeople, looksLikeName, pickInternalLinks, guessEmails, pageText, rootDomain,
} from '../src/extract.js';
import { toCsv } from '../src/csv.js';
import { qualifies } from '../src/jobs.js';
import { buildSearchUrls, placeIdFromUrl } from '../src/sources/googleMaps.js';
import { buildOverpassQuery } from '../src/sources/osm.js';

const encodeCf = (email, key = 0x42) => key.toString(16).padStart(2, '0') + [...email].map((c) => (c.charCodeAt(0) ^ key).toString(16).padStart(2, '0')).join('');

describe('emails', () => {
  it('finds mailto, plain text, cloudflare and obfuscated emails', () => {
    const html = `<html><body>
      <a href="mailto:Sarah.Lee@AcmeDental.com?subject=hi">Email</a>
      <p>Write to info@acmedental.com or bob [at] acmedental [dot] com</p>
      <span class="__cf_email__" data-cfemail="${encodeCf('owner@acmedental.com')}">[email protected]</span>
      <img src="logo@2x.png"><script>var s="abcdef0123456789abcdef0123456789@sentry.io"</script>
    </body></html>`;
    const emails = extractEmails(html);
    expect(emails).toEqual(expect.arrayContaining(['sarah.lee@acmedental.com', 'info@acmedental.com', 'bob@acmedental.com', 'owner@acmedental.com']));
    expect(emails.some((e) => e.includes('sentry') || e.includes('png'))).toBe(false);
  });
  it('rejects junk', () => {
    expect(cleanEmail('user@example.com')).toBeNull();
    expect(cleanEmail('image@2x.png')).toBeNull();
    expect(cleanEmail('john.doe@company.com')).toBeNull();
    expect(cleanEmail('mailto:sam@shop.co.uk')).toBe('sam@shop.co.uk');
  });
  it('decodes cloudflare and deobfuscates', () => {
    expect(decodeCfEmail(encodeCf('a@b.com'))).toBe('a@b.com');
    expect(deobfuscate('mike (at) site (dot) com')).toBe('mike@site.com');
  });
  it('classifies generic emails', () => {
    expect(isGenericEmail('info@x.com')).toBe(true);
    expect(isGenericEmail('appointments@x.com')).toBe(true);
    expect(isGenericEmail('sarah@x.com')).toBe(false);
  });
});

describe('phones', () => {
  it('extracts tel links and text numbers, normalized', () => {
    const $ = cheerio.load('<a href="tel:+1-512-717-3147">Call</a>');
    const phones = extractPhones($, 'Office: (512) 548-8584. Fax 512-555-01', 'US');
    expect(phones.map((p) => p.e164)).toEqual(expect.arrayContaining(['+15127173147', '+15125488584']));
  });
  it('extracts whatsapp numbers', () => {
    const $ = cheerio.load('<a href="https://wa.me/923001234567">WhatsApp</a><a href="https://api.whatsapp.com/send?phone=971501234567">x</a>');
    expect(extractWhatsApp($)).toEqual(['+923001234567', '+971501234567']);
  });
});

describe('socials', () => {
  it('extracts company and people linkedin, facebook, instagram', () => {
    const $ = cheerio.load(`
      <a href="https://www.linkedin.com/company/acme-dental/">Li</a>
      <a href="https://linkedin.com/in/jane-doe-dds?trk=x">Jane</a>
      <a href="https://facebook.com/acmedental">Fb</a>
      <a href="https://www.facebook.com/sharer/sharer.php?u=x">share</a>
      <a href="https://instagram.com/acme.dental/">Ig</a>`);
    const s = extractSocials($);
    expect(s.linkedinCompany).toBe('https://www.linkedin.com/company/acme-dental');
    expect(s.linkedinPeople).toEqual(['https://www.linkedin.com/in/jane-doe-dds']);
    expect(s.facebook).toBe('https://www.facebook.com/acmedental');
    expect(s.instagram).toBe('https://www.instagram.com/acme.dental');
  });
});

describe('people', () => {
  it('validates names', () => {
    expect(looksLikeName('Jane Doe')).toBe(true);
    expect(looksLikeName('Dr. Michael O\'Brien')).toBe(true);
    expect(looksLikeName('Our Team')).toBe(false);
    expect(looksLikeName('Book Appointment Today')).toBe(false);
    expect(looksLikeName('jane')).toBe(false);
  });
  it('finds people in team cards, text and json-ld', () => {
    const html = `<html><head><script type="application/ld+json">{"@type":"Organization","founder":{"@type":"Person","name":"Carlos Rivera"}}</script></head><body>
      <div class="card"><h3>Sarah Johnson</h3><p>Owner &amp; Lead Dentist</p></div>
      <div class="card"><h3>Tom Baker</h3><p>Office Manager</p></div>
      <p>Welcome! Mark Chen, CEO of Acme, started the practice.</p>
      <p>Founded by Lisa Wong in 2009.</p>
    </body></html>`;
    const $ = cheerio.load(html);
    const text = pageText(cheerio.load(html));
    const people = [...extractPeople($, ''), ...extractPeople(cheerio.load(html), text)];
    const names = people.map((p) => p.name);
    expect(names).toEqual(expect.arrayContaining(['Carlos Rivera', 'Sarah Johnson', 'Mark Chen', 'Tom Baker']));
    expect(people.find((p) => p.name === 'Sarah Johnson').role).toBe('Owner');
    expect(people.find((p) => p.name === 'Carlos Rivera').role).toBe('Founder');
  });
});

describe('links and guesses', () => {
  it('picks contact/about/team pages on the same domain', () => {
    const $ = cheerio.load(`
      <a href="/about-us">About</a><a href="/our-team/">Meet the team</a><a href="contact">Contact</a>
      <a href="/blog/post-1">Blog</a><a href="https://other.com/contact">x</a><a href="/files/menu.pdf">menu</a>`);
    const links = pickInternalLinks($, 'https://www.acme.com/', 5);
    expect(links).toEqual(expect.arrayContaining(['https://www.acme.com/about-us', 'https://www.acme.com/our-team/', 'https://www.acme.com/contact']));
    expect(links.some((l) => l.includes('other.com') || l.includes('blog') || l.includes('.pdf'))).toBe(false);
  });
  it('guesses email patterns', () => {
    const g = guessEmails('Dr. José García', 'acme.com');
    expect(g.slice(0, 4)).toEqual(['jose@acme.com', 'jose.garcia@acme.com', 'josegarcia@acme.com', 'jgarcia@acme.com']);
  });
  it('gets root domains', () => {
    expect(rootDomain('https://www.Acme.com/x?y')).toBe('acme.com');
  });
});

describe('sources', () => {
  it('builds maps search urls with a grid', () => {
    const urls = buildSearchUrls('dentist', 'Austin, TX', { bbox: { south: 30, north: 30.5, west: -98, east: -97.5 } });
    expect(urls[0]).toContain('dentist%20in%20Austin%2C%20TX');
    expect(urls.length).toBe(1 + 9 + 36);
    expect(urls[1]).toMatch(/@30\.\d+,-97\.\d+,\d+z/);
  });
  it('parses place ids', () => {
    expect(placeIdFromUrl('https://www.google.com/maps/place/X/data=!4m7!3m6!1s0x8644b4eb0b01986f:0x6b241d4769ed491e!8m2')).toBe('0x8644b4eb0b01986f:0x6b241d4769ed491e');
  });
  it('builds overpass queries', () => {
    const q = buildOverpassQuery('dentists', { osmType: 'relation', osmId: 113314, bbox: {} }, 50);
    expect(q).toContain('area(3600113314)');
    expect(q).toContain('"amenity"="dentist"');
  });
});

describe('job filters and csv', () => {
  it('applies requirements', () => {
    const lead = { email: 'a@b.com', phone: null, decisionMaker: null };
    expect(qualifies(lead, { requireEmail: true })).toBe(true);
    expect(qualifies(lead, { requireEmail: true, requirePhone: true })).toBe(false);
    expect(qualifies(lead, { requireDecisionMaker: true })).toBe(false);
  });
  it('writes safe csv', () => {
    const csv = toCsv([{ business: 'A, "B"', email: '=cmd()', phone: '+1 512', emails: [], phones: [], people: [] }]);
    expect(csv).toContain('"A, ""B"""');
    expect(csv).toContain("'=cmd()");
    expect(csv).toContain('+1 512');
  });
});

describe('regressions', () => {
  it('does not glue text across elements', () => {
    const html = '<table><tr><td>(512) 454-0414</td><td>Email</td><td>info@smileaustin.com</td><td>Address</td></tr></table><p>Email<br>hello@x-dental.com</p>';
    const text = pageText(cheerio.load(html));
    const emails = extractEmails(cheerio.load(html), text);
    expect(emails.sort()).toEqual(['hello@x-dental.com', 'info@smileaustin.com']);
  });
  it('ignores form labels and questions as people', () => {
    const html = '<form><label><span>Appt Preference</span><span>DO YOU HAVE DENTAL INSURANCE?</span></label></form><div><h3>Wellness Plan</h3><p>Do We See Kids?</p></div>';
    expect(extractPeople(cheerio.load(html), pageText(cheerio.load(html)))).toEqual([]);
  });
});
