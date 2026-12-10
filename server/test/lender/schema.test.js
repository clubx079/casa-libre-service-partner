import { describe, it, expect } from 'vitest';
import {
  newLender, lenderId, mergeLenders, rootDomainOf, normName, sameName, splitFullName, isLeadershipTitle,
  prov, unionSources, countIndependent, isEmpty, dmConfirmed, normCompany,
} from '../../src/lender/schema.js';

describe('lender schema', () => {
  it('newLender builds the full empty record and derives domain + id', () => {
    const l = newLender({ company: 'Acme Lending LLC', website: 'https://www.AcmeLending.com/loans', hq: { state: 'FL' } });
    expect(l.domain).toBe('acmelending.com');
    expect(l.id).toBe('acmelending.com');
    expect(l.hq).toEqual({ city: null, state: 'FL', address: null });
    expect(l.signals.googleAds).toEqual({ running: null, evidence: null, url: null });
    expect(l.contacts.owner).toEqual({ email: null, phone: null });
    expect(l.stages).toHaveProperty('grok', null);
    expect(l.type).toBe('unknown');
    // defaults are not shared between records
    newLender().notes.push('x');
    expect(newLender().notes).toEqual([]);
  });

  it('lenderId falls back to slug(company)+state', () => {
    expect(lenderId({ company: 'Smith & Sons Capital, LLC', state: 'TX' })).toBe('smith-and-sons-capital-tx');
    expect(lenderId({ domain: 'https://loans.example.co.uk/x' })).toBe('example.co.uk');
    expect(lenderId({})).toBeNull();
  });

  it('rootDomainOf strips subdomains', () => {
    expect(rootDomainOf('apply.www.foo.com')).toBe('foo.com');
    expect(rootDomainOf('http://foo.com')).toBe('foo.com');
    expect(rootDomainOf(null)).toBeNull();
  });

  it('names and titles', () => {
    expect(normName("Dr. José  O'Neil, Jr.")).toBe('jose oneil');
    expect(sameName('Robert J. Smith', 'robert smith')).toBe(true);
    expect(sameName('Robert Smith', 'Roberta Smith')).toBe(false);
    expect(splitFullName('Mary Ann K. Jones')).toEqual({ firstName: 'Mary', lastName: 'Jones' });
    expect(isLeadershipTitle('Founder & CEO')).toBe(true);
    expect(isLeadershipTitle('Managing Member')).toBe(true);
    expect(isLeadershipTitle('Vice President of Lending')).toBe(false);
    expect(isLeadershipTitle('Loan Officer')).toBe(false);
    expect(normCompany('Acme Capital Group, LLC')).toBe('acme capital');
  });

  it('provenance helpers count independent origins', () => {
    const s = unionSources([prov('website', 'https://a.com/about')], [prov('website_team', 'https://a.com/team'), prov('website', 'https://a.com/about')]);
    expect(s).toHaveLength(2);
    expect(countIndependent(s)).toBe(1);
    expect(countIndependent([...s, prov('sunbiz', 'https://search.sunbiz.org/x')])).toBe(2);
    expect(countIndependent([...s, prov('grok', 'https://x.com/y')])).toBe(2);
    expect(dmConfirmed({ name: 'A B', title: 'Owner', sources: [...s, prov('sunbiz', 'u')] })).toBe(true);
    expect(dmConfirmed({ name: 'A B', title: 'Owner', sources: s })).toBe(false);
  });

  it('isEmpty treats empty nested objects and "unknown" as empty', () => {
    expect(isEmpty({ a: null, b: [], c: { d: '' } })).toBe(true);
    expect(isEmpty('unknown')).toBe(true);
    expect(isEmpty(0)).toBe(false);
    expect(isEmpty(false)).toBe(false);
  });
});

describe('mergeLenders', () => {
  const a = newLender({
    company: 'Acme Lending', website: 'https://acmelending.com', hq: { state: 'FL' },
    discoveredFrom: [{ source: 'privatelenderlink', url: 'https://p/1', detail: '12 loans' }],
    notes: ['discover: ok'],
    contacts: { business: { emails: [{ value: 'info@acmelending.com', source: 'website', url: 'u1', status: 'unknown' }] } },
  });
  const b = newLender({
    company: 'ACME LENDING LLC', website: 'https://www.acmelending.com', hq: { city: 'Miami', state: 'FL' },
    discoveredFrom: [{ source: 'google_maps', url: 'https://maps/2' }, { source: 'privatelenderlink', url: 'https://p/1' }],
    type: 'direct_lender', notes: ['qualify: ok'],
    contacts: { business: { emails: [{ value: 'INFO@acmelending.com', source: 'maps', url: 'u2', status: 'unknown' }, { value: 'loans@acmelending.com', source: 'website', url: 'u3', status: 'unknown' }] } },
  });

  it('unions discoveredFrom and notes, keeps non-empty values', () => {
    const m = mergeLenders(a, b);
    expect(m.discoveredFrom.map((d) => d.source)).toEqual(['privatelenderlink', 'google_maps']);
    expect(m.notes).toEqual(['discover: ok', 'qualify: ok']);
    expect(m.company).toBe('Acme Lending');
    expect(m.hq.city).toBe('Miami');
    expect(m.type).toBe('direct_lender');
    expect(m.contacts.business.emails.map((e) => e.value)).toEqual(['info@acmelending.com', 'loans@acmelending.com']);
    // inputs untouched
    expect(a.hq.city).toBeNull();
  });

  it('never overwrites a confirmed decision maker with an unconfirmed one', () => {
    const x = { ...a, decisionMaker: { name: 'Jane Roe', title: 'Founder', confirmed: true, sources: [{ source: 'website', url: 'w' }, { source: 'sunbiz', url: 's' }] } };
    const y = { ...b, decisionMaker: { name: 'John Doe', title: 'CEO', confirmed: false, sources: [{ source: 'website', url: 'w2' }] } };
    expect(mergeLenders(x, y).decisionMaker.name).toBe('Jane Roe');
    expect(mergeLenders(y, x).decisionMaker.name).toBe('Jane Roe');
  });

  it('same person: sources union and confirmed is sticky', () => {
    const x = { ...a, decisionMaker: { name: 'Jane Roe', title: 'Founder', confirmed: false, sources: [{ source: 'website', url: 'w' }] } };
    const y = { ...b, decisionMaker: { name: 'Jane A. Roe', title: null, confirmed: true, sources: [{ source: 'sunbiz', url: 's' }] } };
    const m = mergeLenders(x, y);
    expect(m.decisionMaker.confirmed).toBe(true);
    expect(m.decisionMaker.title).toBe('Founder');
    expect(m.decisionMaker.sources).toHaveLength(2);
  });

  it('keeps the confirmed LinkedIn and the verified owner email', () => {
    const x = { ...a, linkedin: { company: null, owner: { url: 'https://linkedin.com/in/jane', confidence: 'confirmed', source: 'website' } },
      contacts: { ...a.contacts, owner: { email: { value: 'jane@acmelending.com', status: 'verified', source: 'mv', url: null }, phone: null } } };
    const y = { ...b, linkedin: { company: null, owner: { url: 'https://linkedin.com/in/other', confidence: 'likely', source: 'search' } },
      contacts: { ...b.contacts, owner: { email: { value: 'j@acmelending.com', status: 'guess', source: 'pattern', url: null }, phone: null } } };
    const m = mergeLenders(y, x);
    expect(m.linkedin.owner.url).toBe('https://linkedin.com/in/jane');
    expect(m.contacts.owner.email.value).toBe('jane@acmelending.com');
  });

  it('blocked sticks and stages keep the latest time', () => {
    const x = { ...a, blocked: null, stages: { ...a.stages, discover: '2026-12-01T00:00:00Z' } };
    const y = { ...b, blocked: 'big_lender', stages: { ...b.stages, discover: '2026-12-02T00:00:00Z' } };
    const m = mergeLenders(x, y);
    expect(m.blocked).toBe('big_lender');
    expect(m.stages.discover).toBe('2026-12-02T00:00:00Z');
  });
});
