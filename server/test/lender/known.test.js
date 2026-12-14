// Skip known: a lender we already have is matched by id, domain, company name or phone (the Dec 14 run found
// Noble Mortgage again under a second website, and Capital Fundings under capfundings.com).
import { describe, it, expect } from 'vitest';
import { nameKey, phoneKey, knownKeys, knownMatch } from '../../src/lender/known.js';
import { runLenderPipeline } from '../../src/lender/pipeline.js';
import { tempRunsDir } from './helpers.js';

const stored = [
  { id: 'noblemortgage-com', domain: 'noblemortgage.com', company: 'Noble Mortgage & Investments, LLC', phone: '+17136808100' },
  { id: 'capfund-com', domain: 'capfund.com', company: 'Capital Fund I, LLC', phone: '(407) 203-0300' },
  { id: 'abc-capital', domain: null, company: 'ABC Capital', phone: null },
];
const keys = knownKeys(stored);

describe('known lenders', () => {
  it('normalizes names: legal suffixes, punctuation and a cut-off last letter are ignored', () => {
    expect(nameKey('Noble Mortgage & Investments, LLC')).toBe(nameKey('Noble Mortgage and Investments L'.replace(' and ', ' & ')));
    expect(nameKey('Brick City Capital Inc.')).toBe(nameKey('Brick City Capital'));
    expect(nameKey('ABC Capital')).toBeNull(); // too short to match on
  });

  it('keys phones by the last 10 digits', () => {
    expect(phoneKey('+1 (713) 680-8100')).toBe('7136808100');
    expect(phoneKey('12345')).toBeNull();
  });

  it('matches by id, domain, name and phone', () => {
    expect(knownMatch({ id: 'noblemortgage-com' }, keys)).toMatch(/already known/);
    expect(knownMatch({ id: 'x', domain: 'capfund.com' }, keys)).toMatch(/already known/);
    expect(knownMatch({ id: 'noblemoney-com', domain: 'noblemoney.com', company: 'Noble Mortgage & Investments' }, keys)).toMatch(/same company name/);
    expect(knownMatch({ id: 'capfundings-com', domain: 'capfundings.com', company: 'Capital Fundings', phone: '+14072030300' }, keys)).toMatch(/same phone/);
    expect(knownMatch({ id: 'y', company: 'Other Lender', contacts: { business: { phones: [{ e164: '+14072030300' }] } } }, keys)).toMatch(/same phone/);
  });

  it('does not match new lenders or short common names', () => {
    expect(knownMatch({ id: 'new-co', domain: 'newco.com', company: 'Brand New Lending Group', phone: '+15550001111' }, keys)).toBeNull();
    expect(knownMatch({ id: 'abc-capital-tx', company: 'ABC Capital' }, keys)).toBeNull();
    expect(knownMatch({ id: 'z' }, new Set())).toBeNull();
  });

  it('pipeline drops a lender that turns out to be known before the paid stages run', async () => {
    const paidCalls = [];
    tempRunsDir();
    await runLenderPipeline({
      name: 'known-guard', log: () => {}, grok: { mode: 'off' }, stages: ['discover', 'qualify', 'people'], excludeIds: keys,
      modules: {
        discoverLenders: async (o) => { if (o.stats) o.stats.raw = 2; return [
          { company: 'Fresh Lending Partners', website: 'https://freshlend.com', discoveredFrom: [{ source: 'aapl', url: 'https://aapl/1' }] },
          { company: 'Capital Fundings', website: 'https://capfundings.com', discoveredFrom: [{ source: 'aapl', url: 'https://aapl/2' }] },
        ]; },
        // qualify finds the phone on the site: that is when the second one shows it is a lead we have
        qualifyLender: async (l) => ({ ...l, phone: l.domain === 'capfundings.com' ? '+14072030300' : '+15550002222' }),
        findDecisionMaker: async (l) => { paidCalls.push(l.domain); return l; },
      },
    });
    expect(paidCalls).toEqual(['freshlend.com']);
  });
});
