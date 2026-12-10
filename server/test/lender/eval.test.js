import { describe, it, expect } from 'vitest';
import { newLender, rootDomainOf, isLeadershipTitle } from '../../src/lender/schema.js';
import { evaluateRun, formatEvalMarkdown, loadGold, goldSeeds, titleMatch, normLinkedin } from '../../src/lender/eval/run.js';

describe('gold set file', () => {
  const gold = loadGold();
  it('has 20-30 small lenders plus the big ones that must be blocked', () => {
    const big = gold.filter((g) => g.expect?.blocked === 'big_lender');
    expect(gold.length - big.length).toBeGreaterThanOrEqual(20);
    expect(big.map((g) => g.id)).toEqual(expect.arrayContaining(['kiavi.com', 'velocitymortgage.com', 'rcncapital.com']));
  });
  it('every record is well formed and every fact has a source URL', () => {
    const ids = new Set();
    for (const g of gold) {
      expect(g.id).toBe(rootDomainOf(g.domain));
      expect(ids.has(g.id)).toBe(false); ids.add(g.id);
      expect(g.company).toBeTruthy();
      expect(g.hq?.state).toMatch(/^[A-Z]{2}$/);
      if (g.decisionMaker) {
        expect(g.decisionMaker.name.split(' ').length).toBeGreaterThanOrEqual(2);
        expect(g.decisionMaker.sources.length).toBeGreaterThanOrEqual(1);
        for (const s of g.decisionMaker.sources) expect(s).toMatch(/^https?:\/\//);
        expect(isLeadershipTitle(g.decisionMaker.title)).toBe(true);
      } else expect(g.expect?.blocked).toBe('big_lender');
      for (const k of ['linkedinOwner', 'linkedinCompany']) if (g[k]) { expect(normLinkedin(g[k].url)).toBeTruthy(); expect(g[k].source).toBeTruthy(); }
    }
  });
  it('turns into seed records for --only-gold', () => {
    const seeds = goldSeeds(gold);
    expect(seeds).toHaveLength(gold.length);
    expect(newLender(seeds[0]).id).toBe(gold[0].id);
  });
});

describe('evaluateRun', () => {
  const gold = [
    { id: 'a.com', company: 'A Capital', domain: 'a.com', expect: { type: 'direct_lender', blocked: null, grade: 'A' }, decisionMaker: { name: 'Robert J. Smith', title: 'Founder & CEO', sources: ['u'] }, linkedinCompany: { url: 'https://www.linkedin.com/company/a-capital/', source: 'site' }, googleAds: { running: false } },
    { id: 'b.com', company: 'B Funding', domain: 'b.com', expect: { type: 'direct_lender', blocked: null, grade: 'B' }, decisionMaker: { name: 'Lisa Park', title: 'President', sources: ['u'] }, linkedinOwner: { url: 'https://linkedin.com/in/lisapark', source: 'site' } },
    { id: 'kiavi.com', company: 'Kiavi', domain: 'kiavi.com', expect: { blocked: 'big_lender', grade: 'C' }, decisionMaker: null },
    { id: 'gone.com', company: 'Gone LLC', domain: 'gone.com', expect: { grade: 'A' }, decisionMaker: { name: 'X Y', title: 'Owner', sources: ['u'] } },
  ];
  const run = [
    newLender({ company: 'A Capital LLC', website: 'https://www.a.com', type: 'direct_lender', score: { grade: 'A' }, decisionMaker: { name: 'Robert Smith', title: 'CEO', confirmed: true, sources: [] }, linkedin: { company: { url: 'https://linkedin.com/company/a-capital?trk=1' } }, signals: { googleAds: { running: false } } }),
    newLender({ company: 'B Funding', website: 'https://b.com', type: 'broker', score: { grade: 'A' }, decisionMaker: { name: 'Mark Park', title: 'President', confirmed: false, sources: [] }, linkedin: { owner: { url: 'https://linkedin.com/in/markpark', confidence: 'likely' } }, contacts: { owner: { email: { value: 'm@b.com', status: 'guess' } } } }),
    newLender({ company: 'Kiavi', website: 'https://kiavi.com', blocked: 'big_lender' }),
  ];

  it('computes precision and coverage per field', () => {
    const r = evaluateRun(run, gold);
    expect(r.matched).toBe(3);
    expect(r.unmatched).toEqual(['gone.com']);
    expect(r.fields.decisionMakerExact).toMatchObject({ gold: 2, predicted: 2, correct: 1 }); // middle initial dropped by normName; unmatched gold lenders not counted
    expect(r.fields.decisionMakerLoose).toMatchObject({ gold: 2, predicted: 2, correct: 1, precision: 0.5, coverage: 0.5 });
    expect(r.fields.titleCompatible).toMatchObject({ predicted: 1, correct: 1 });
    expect(r.fields.title).toMatchObject({ predicted: 1, correct: 0 });
    expect(r.fields.linkedinCompany).toMatchObject({ gold: 1, predicted: 1, correct: 1 });
    expect(r.fields.linkedinOwner).toMatchObject({ gold: 1, predicted: 1, correct: 0 });
    expect(r.fields.googleAds).toMatchObject({ gold: 1, correct: 1 });
    expect(r.fields.blockedBig).toMatchObject({ gold: 1, correct: 1 });
    expect(r.fields.grade).toMatchObject({ gold: 2, predicted: 2, correct: 1 });
    expect(r.fields.type).toMatchObject({ predicted: 2, correct: 1 });
    expect(r.ownerEmailStatus).toEqual({ none: 1, guess: 1 });
    expect(r.perLender.find((p) => p.id === 'b.com').issues.join(' ')).toMatch(/owner email belongs to a wrong decision maker/);
    const md = formatEvalMarkdown(r);
    expect(md).toContain('| Decision maker name (first + last) | 2 | 2 | 1 | 50% | 50% |');
    expect(md).toContain('Mismatches:');
  });

  it('title + LinkedIn normalisation', () => {
    expect(titleMatch('Co-Founder & CEO', 'founder and ceo')).toEqual({ exact: false, compatible: true });
    expect(titleMatch('Managing Member', 'managing member')).toEqual({ exact: true, compatible: true });
    expect(titleMatch('Loan Officer', 'President').compatible).toBe(false);
    expect(normLinkedin('https://www.linkedin.com/in/Jane-Doe-12/?x=1')).toBe('in/jane-doe-12');
  });
});
