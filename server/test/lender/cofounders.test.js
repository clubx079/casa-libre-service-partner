import { describe, it, expect } from 'vitest';
import { heuristicTeamPeople } from '../../src/lender/people/website.js';
import { recomputeDecisionMaker } from '../../src/lender/people/index.js';
import { leadershipRoleCount } from '../../src/lender/people/names.js';

// Real shape of corridorfunding.com/about (2026-12-10): story names both founders, team cards differ.
const HTML = `<html><body><h2>About Us</h2>
<p>Jasen Miller and Jason Hirko founded Corridor Funding in 2016 after noticing a gap.</p>
<h2>Meet the Team</h2>
<div class="member"><h3>Jasen Miller</h3><p>Managing Partner</p><p>As a Managing Partner and Co-Founder, Jasen runs operations.</p></div>
<div class="member"><h3>Jason Hirko</h3><p>Partner</p><p>Jason Hirko is a Partner and Co-Founder.</p></div>
</body></html>`;

describe('co-founders named together', () => {
  it('gives both names a founder role, not only the one next to "founded"', () => {
    const { found } = heuristicTeamPeople(HTML);
    const miller = found.find((p) => p.name === 'Jasen Miller');
    const hirko = found.find((p) => p.name === 'Jason Hirko');
    expect(miller?.title).toMatch(/co-founder/i);
    expect(miller?.title).toMatch(/managing partner/i);
    expect(hirko?.title).toMatch(/co-founder/i);
  });

  it('prefers the co-founder who also runs the firm', () => {
    const url = 'https://corridorfunding.com/about/';
    const lender = { people: [
      { name: 'Jason Hirko', sources: [{ source: 'website', url, detail: 'Co-Founder & Partner' }] },
      { name: 'Jasen Miller', sources: [{ source: 'website', url, detail: 'Co-Founder & Managing Partner' }] },
    ] };
    recomputeDecisionMaker(lender);
    expect(lender.decisionMaker.name).toBe('Jasen Miller');
  });

  it('counts leadership roles in a title', () => {
    expect(leadershipRoleCount('Co-Founder & Managing Partner')).toBe(2);
    expect(leadershipRoleCount('Co-Founder & Partner')).toBe(1);
    expect(leadershipRoleCount('Vice President')).toBe(0);
  });
});

import { tidyTitle } from '../../src/lender/people/names.js';
describe('tidyTitle (real titles from the 2026-12-10 gold run)', () => {
  it.each([
    ['CO-CEO & FOUNDER| jon@alfieloans.comMobile/Txt 828-552-0166', 'Co-CEO & Founder'],
    ['PRINCIPAL | FATHER', 'Principal'],
    ['Founder of Central Lending. Mortgage Pool and more', 'Founder of Central Lending'],
    ['CEO & Founder “Mr. Private Lender”', 'CEO & Founder'],
    ['Co-Founder & Managing Partner', 'Co-Founder & Managing Partner'],
    ['President', 'President'],
    ['Founder (Residential Mortgage Loan Originator, NMLS ID#', 'Founder'],
    ['Our founder', 'Founder'],
    ['– FOUNDER AND CEO', 'Founder And CEO'],
  ])('%s', (raw, want) => expect(tidyTitle(raw)).toBe(want));
});

describe('search-only people (namesake companies)', () => {
  const reg = { source: 'state_register_fl', url: 'https://www.bizprofile.net/fl/x', detail: 'Manager, Authorized Member' };
  const li = (name, detail) => ({ name, sources: [{ source: 'linkedin_search', url: `https://www.linkedin.com/in/${name}`, detail }] });
  it('a register-named manager beats a LinkedIn-only "Founder" (real case: capitalfunding.com)', () => {
    const lender = { people: [li('Wayne Brandt', 'Founder and Managing Partner'), { name: 'David J Dinatale', sources: [reg] }] };
    recomputeDecisionMaker(lender);
    expect(lender.decisionMaker.name).toBe('David J Dinatale');
  });
  it('several different LinkedIn-only owners -> blank', () => {
    const lender = { people: [li('Wayne Brandt', 'Founder'), li('Ray Sebastian', 'Owner, Capital Funding')] };
    recomputeDecisionMaker(lender);
    expect(lender.decisionMaker).toBeNull();
  });
  it('one LinkedIn-only owner is still used', () => {
    const lender = { people: [li('Ray Sebastian', 'Owner')] };
    recomputeDecisionMaker(lender);
    expect(lender.decisionMaker.name).toBe('Ray Sebastian');
  });
});

import { computeScore } from '../../src/lender/score.js';
describe('grade guards (friday run 2026-12-10)', () => {
  const base = () => ({
    type: 'direct_lender', typeEvidence: { confidence: 0.95 }, activity: { loans: 199 },
    signals: { googleAds: { running: false }, gbp: null, gbpChecked: true, traffic: { tier: 'low' }, site: { reachable: true } },
    stages: { people: 'x', contacts: 'x' },
    decisionMaker: { name: 'Bruce Roberts', confirmed: false },
    contacts: { business: { phones: [{ e164: '+15555550100' }], emails: [] }, owner: { email: null, phone: null } },
    notes: [],
  });
  it('a possible namesake website forces C', () => {
    const l = base(); l.notes.push('qualify: website x.com was found by web search and its text does not clearly show a private lender; it may be a namesake');
    expect(computeScore(l).grade).toBe('C');
  });
  it('a broker is never A', () => {
    const l = base(); l.type = 'broker';
    expect(computeScore(l).grade).not.toBe('A');
  });
  it('the same lender without those flags can be A', () => {
    expect(computeScore(base()).grade).toBe('A');
  });
});

import { parseUsAddress, registerLocation, fillHq, fillRecency } from '../../src/lender/hq.js';
describe('HQ + recency', () => {
  it('parses a Google profile address', () => {
    expect(parseUsAddress('100 Biscayne Blvd Suite 1210, Miami, FL 33132, United States')).toMatchObject({ city: 'Miami', state: 'FL', zip: '33132' });
  });
  it('reads state + city from a register URL', () => {
    expect(registerLocation('https://www.bizprofile.net/fl/boca-raton/capital-funding-financial-llc')).toMatchObject({ state: 'FL', city: 'Boca Raton' });
  });
  it('keeps the lending region apart from the HQ', () => {
    const l = fillHq({ hq: { city: 'Louisville', state: null }, discovery: { regionState: 'FL' } });
    expect(l.hq.state).toBeNull();
    expect(l.lendsIn).toEqual(['FL']);
  });
  it('takes the newest loan and the highest 90-day count', () => {
    const l = fillRecency({ activity: { loans: 15, byRegion: [{ last90: 0, lastLoan: '2026-05-18' }, { last90: 1, lastLoan: '2026-11-04' }] } }, new Date('2026-12-10T00:00:00Z'));
    expect(l.activity).toMatchObject({ lastLoan: '2026-11-04', last90: 1, daysSinceLastLoan: 36 });
  });
});
