import { describe, it, expect } from 'vitest';
import * as cheerio from 'cheerio';
import {
  companyMatch, sameName, parseResult, scoreResults, buildQueries, shortCompany, domainLabelOf,
} from '../src/enrich/linkedin.js';
import { companyNames } from '../src/enrich/website.js';

// Titles below are real search results captured while building this feature.
const res = (title, url, snippet = '') => ({ title, url, snippet });

describe('company matching', () => {
  it('ignores legal suffixes and extra words', () => {
    expect(companyMatch('President at Arrington Roofing Co., Inc', ['Arrington Roofing'])).toBe(1);
    expect(companyMatch('Founder @ Union Square House Real Estate', ['Union Square House Real Estate Broker LLC'])).toBeGreaterThanOrEqual(0.6);
  });
  it('requires a distinctive word, not just the industry', () => {
    expect(companyMatch('Owner at Elite Roofing', ['Arrington Roofing'])).toBe(0);
  });
  it('matches through the website domain', () => {
    expect(companyMatch('CEO, DTXConstruction', [], domainLabelOf('dtxconstruction.net'))).toBe(1);
  });
  it('accepts any known alias', () => {
    expect(companyMatch('Co-Owner at ARC Exteriors LLC', ['Arrington Roofing', 'ARC Exteriors LLC'])).toBe(1);
  });
});

describe('names', () => {
  it('tolerates middle names and initials', () => {
    expect(sameName('Andrew S. Kryder', 'Andrew Kryder')).toBe(true);
    expect(sameName('Obaid Sayed', 'Obaid Sayed Manzar')).toBe(true);
    expect(sameName('Dr. Mike Tran', 'Michael Tran')).toBe(false);
    expect(sameName('Chris Arrington', 'Chris Arlington')).toBe(false);
  });
  it('parses result titles', () => {
    expect(parseResult(res('Chris Arrington - President at Arrington Roofing Co., Inc .. | LinkedIn', 'https://www.linkedin.com/in/chris-arrington-3a255027?trk=x')))
      .toMatchObject({ name: 'Chris Arrington', url: 'https://www.linkedin.com/in/chris-arrington-3a255027' });
    expect(parseResult(res('Some Company | LinkedIn', 'https://www.linkedin.com/company/x'))).toBeNull();
    expect(parseResult(res('Obaid Sayed Manzar - Founder @ Union Square House', 'https://ae.linkedin.com/in/obaid-sayed-manzar-99595253')).url)
      .toBe('https://www.linkedin.com/in/obaid-sayed-manzar-99595253');
  });
});

describe('scoring results', () => {
  const ctx = { aliases: ['Arrington Roofing'], domainLabel: 'arringtonroofing', city: 'Dallas', knownPeople: [{ name: 'Chris Arrington' }] };

  it('keeps the right person and drops a namesake at another company', () => {
    const m = scoreResults([
      res('Chris Arrington - President at Arrington Roofing Co., Inc ..', 'https://www.linkedin.com/in/chris-arrington-3a255027'),
      res('Chris Arrington - Technology Operations | Program Management', 'https://www.linkedin.com/in/chris-arrington'),
    ], ctx);
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ linkedin: 'https://www.linkedin.com/in/chris-arrington-3a255027', confidence: 'high', matchedPerson: 'Chris Arrington' });
  });

  it('finds unknown owners when the company matches', () => {
    const m = scoreResults([
      res('Jacob Stamper - Co-Owner at Stamper Roofing & Construction', 'https://www.linkedin.com/in/jacob-stamper-15ab0117'),
      res('Rosemary Stamper - Co-Owner/ Residential Manager at Stamper Roofing', 'https://www.linkedin.com/in/rosemary-stamper-b8b17092'),
      res('Laura Wood - Office Manager at Snow Dental', 'https://www.linkedin.com/in/laura-wood'),
    ], { aliases: ['Stamper Roofing & Construction'], city: 'Dallas', knownPeople: [] });
    expect(m.map((x) => x.name)).toEqual(['Jacob Stamper', 'Rosemary Stamper']);
    expect(m.every((x) => x.confidence === 'high')).toBe(true);
  });

  it('accepts a known name in the right city at medium confidence when the company differs', () => {
    const m = scoreResults([res('Chris Arrington - Roofing Contractor', 'https://www.linkedin.com/in/ca', 'Dallas, Texas · ARC Exteriors')], ctx);
    expect(m[0]).toMatchObject({ confidence: 'medium' });
  });

  it('rejects agency people and non-leaders whose snippet only mentions the company', () => {
    const m = scoreResults([
      res('Zeeshan Ali - Google Ads That Pay for Them', 'https://www.linkedin.com/in/zeeshan-ali-google-ads', 'Founder of an agency. Clients: AM Roofing Company, Low Cost Roofing'),
      res('Franklin Lema - Business Administration Major', 'https://www.linkedin.com/in/franklinlema', 'TopCraft Roofing'),
      res('Lewelen Empie - Personal Chief of Staff & Executive Assistant', 'https://www.linkedin.com/in/lewelenempie', 'StazOn Roofing'),
    ], { aliases: ['AM Roofing Company', 'TopCraft Roofing', 'StazOn Roofing'], knownPeople: [] });
    expect(m).toEqual([]);
  });

  it('rejects everything when nothing ties it to the business', () => {
    expect(scoreResults([res('Jane Roe - Owner at Elite Roofing', 'https://www.linkedin.com/in/jr', 'Austin')], ctx)).toEqual([]);
  });

  it('downgrades two equally good profiles for the same person', () => {
    const m = scoreResults([
      res('Andrew Kryder - Litigation Attorney and Founding Partner at The Kryder Law Group', 'https://www.linkedin.com/in/andrew-s-kryder-esq'),
      res('Andrew Kryder - Founding Partner at The Kryder Law Group', 'https://www.linkedin.com/in/andrew-kryder-865001230'),
    ], { aliases: ['The Kryder Law Group, LLC'], knownPeople: [{ name: 'Andrew S. Kryder' }] });
    expect(m).toHaveLength(1);
    expect(m[0].confidence).toBe('medium');
  });
});

describe('queries and aliases', () => {
  it('searches by decision-maker name first', () => {
    const qs = buildQueries({ businessName: 'Swish Dental - Midtown', aliases: ['Swish Dental - Midtown'], decisionMaker: 'Viraj Desai', city: 'Houston' });
    expect(qs[0]).toBe('site:linkedin.com/in "Viraj Desai" Swish Dental');
    expect(qs[1]).toBe(`"Viraj Desai" Swish Dental linkedin`);
    expect(qs[2]).toContain("Houston");
  });
  it('strips branch names and legal forms', () => {
    expect(shortCompany('Knox Roofing, LLC')).toBe('Knox Roofing');
    expect(shortCompany('Aspen Dental - Houston, TX (NW Crossing)')).toBe('Aspen Dental');
  });
  it('collects company names from a website', () => {
    const html = `<html><head><title>Home | Arrington Roofing &amp; Restoration</title>
      <meta property="og:site_name" content="Arrington Roofing">
      <script type="application/ld+json">{"@type":"RoofingContractor","name":"x"}</script>
      <script type="application/ld+json">{"@type":"LocalBusiness","name":"Arrington Roofing Co","legalName":"ARC Exteriors LLC"}</script>
      </head><body><footer>© 2026 Arrington Roofing Company. All rights reserved.</footer></body></html>`;
    const names = companyNames(cheerio.load(html), '© 2026 Arrington Roofing Company. All rights reserved.');
    expect(names).toEqual(expect.arrayContaining(['Arrington Roofing', 'Arrington Roofing & Restoration', 'Arrington Roofing Co', 'ARC Exteriors LLC', 'Arrington Roofing Company']));
  });
});
