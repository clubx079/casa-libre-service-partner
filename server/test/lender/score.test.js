import { describe, it, expect } from 'vitest';
import { computeScore, scoreLender, templateWhyFit, WEIGHTS } from '../../src/lender/score.js';
import { newLender } from '../../src/lender/schema.js';

const NOW_YEAR = new Date().getFullYear();

// A small, under-marketed, active lender with a reachable owner (Roland's "Welend" profile).
function idealSmall(over = {}) {
  return newLender({
    domain: 'smalllender.com', company: 'Small Lender LLC', hq: { city: 'Tampa', state: 'FL' },
    type: 'direct_lender', typeEvidence: { confidence: 0.9, reasons: [], url: null },
    activity: { loans: 14, period: 'Q2 2025', source: 'privatelenderlink', url: 'https://x' },
    signals: {
      googleAds: { running: false, evidence: 'Transparency Center: 0 ads', url: 'https://adstransparency.google.com/?region=US&domain=smalllender.com', adCount: 0 },
      tags: { googleAds: false, ga4: false, gtm: false, metaPixel: false, linkedinInsight: false, other: [], ids: { aw: [], ga4: [], gtm: [], ua: [], meta: [], linkedin: [] } },
      gbp: { name: 'Small Lender', rating: 4.9, reviews: 35, url: 'https://maps.google.com/?cid=1' },
      traffic: { tier: 'none', evidence: 'not in Tranco' },
      site: { reachable: true, https: true, hasPhone: false, hasForm: true, hasApply: false, copyrightYear: NOW_YEAR - 3, platform: 'wix', builder: true, mobileViewport: true, issues: [] },
      gbpChecked: true, gbpEvidence: 'matched',
    },
    decisionMaker: { name: 'Jane Doe', firstName: 'Jane', lastName: 'Doe', title: 'Founder', sources: [{ source: 'website', url: 'a' }, { source: 'sunbiz', url: 'b' }], confirmed: true },
    contacts: { business: { emails: [], phones: [], whatsapp: [] }, owner: { email: { value: 'jane@smalllender.com', status: 'verified', source: 'mv', url: null }, phone: null } },
    stages: { signals: '2026-12-10T00:00:00Z', people: '2026-12-10T00:00:00Z', contacts: '2026-12-10T00:00:00Z' },
    ...over,
  });
}

// A big, heavily marketed lender (Kiavi-like, from the smoke run).
function bigLender() {
  return newLender({
    domain: 'kiavi.com', company: 'Kiavi', type: 'direct_lender', typeEvidence: { confidence: 0.9 },
    signals: {
      googleAds: { running: true, adCount: 200, lastShown: '2026-12-10', evidence: '~200 ads' },
      tags: { googleAds: 'AW-972397941', ga4: 'G-4DZH8JWC61', gtm: 'GTM-TXRL28', metaPixel: true, linkedinInsight: true, other: ['bing_ads', 'reddit_pixel', 'hubspot', 'segment', 'marketo'], ids: { aw: ['AW-972397941'], ga4: [], gtm: [], ua: [], meta: [], linkedin: [] } },
      gbp: { name: 'Kiavi', rating: 4.4, reviews: 745 },
      traffic: { tier: 'high' },
      site: { reachable: true, https: true, hasPhone: true, hasForm: true, hasApply: true, copyrightYear: NOW_YEAR, platform: 'hubspot_cms', builder: false, mobileViewport: true, issues: [] },
    },
    stages: { signals: 'x' },
  });
}

describe('computeScore', () => {
  it('grades an active, under-marketed lender with a reachable owner A', () => {
    const r = computeScore(idealSmall());
    expect(r.grade).toBe('A');
    expect(r.points).toBeGreaterThanOrEqual(WEIGHTS.thresholds.A);
    expect(r.reasons.join(' | ')).toMatch(/not running Google Ads/);
    expect(r.reasons.join(' | ')).toMatch(/35 Google reviews/);
    expect(r.reasons.join(' | ')).toMatch(/wix site/);
  });

  it('grades a big heavy advertiser C with a cap', () => {
    const r = computeScore(bigLender());
    expect(r.grade).toBe('C');
    expect(r.caps.join(' ')).toMatch(/heavy marketing/);
    expect(r.points).toBeLessThan(0);
    expect(r.reasons.join(' ')).toMatch(/heavy marketing stack/);
  });

  it('blocked or bank -> C regardless of points', () => {
    expect(computeScore(idealSmall({ blocked: 'big_lender' })).grade).toBe('C');
    expect(computeScore(idealSmall({ type: 'bank' })).grade).toBe('C');
  });

  it('caps at B until the people stage has run', () => {
    const l = idealSmall({ decisionMaker: null, stages: { signals: 'x' }, contacts: { business: { emails: [], phones: [], whatsapp: [] }, owner: { email: null, phone: null } } });
    const r = computeScore(l);
    expect(r.grade).toBe('B');
    expect(r.notA).toContain('decision maker not checked yet');
  });

  it('no decision maker after the people stage -> C', () => {
    const r = computeScore(idealSmall({ decisionMaker: null }));
    expect(r.grade).toBe('C');
    expect(r.caps).toContain('no decision maker');
  });

  it('guess-only owner email is not a usable contact; business phone still counts', () => {
    const l = idealSmall();
    l.contacts.owner.email = { value: 'jane@smalllender.com', status: 'guess' };
    const r = computeScore(l);
    expect(r.caps).toContain('no contact');
    l.contacts.business.phones = [{ value: '(813) 555-0100', e164: '+18135550100' }];
    const r2 = computeScore(l);
    expect(r2.caps).not.toContain('no contact');
  });

  it('running Google Ads stops A; many reviews stops A', () => {
    const l = idealSmall();
    l.signals.googleAds = { running: true, adCount: 3 };
    expect(computeScore(l).grade).not.toBe('A');
    const m = idealSmall();
    m.signals.gbp.reviews = 220;
    expect(computeScore(m).grade).not.toBe('A');
  });

  it('parked / unreachable site -> C', () => {
    const l = idealSmall();
    l.signals.site = { reachable: false, parked: true, issues: ['parked'] };
    const r = computeScore(l);
    expect(r.grade).toBe('C');
    expect(r.caps[0]).toMatch(/parked/);
  });

  it('big size claims on the site -> C even without ads (Velocity-like)', () => {
    const l = idealSmall();
    l.signals.site.scale = { fundedBillions: 11.3, fundedQuote: 'over $11.3 billion in funded loans', publicCompany: false };
    const r = computeScore(l);
    expect(r.grade).toBe('C');
    expect(r.reasons.join(' ')).toMatch(/\$11\.3 billion/);
    l.signals.site.scale = { fundedBillions: 3, publicCompany: false };
    expect(computeScore(l).reasons.join(' ')).toMatch(/large volume/);
  });

  it('site points are capped', () => {
    const l = idealSmall();
    l.signals.site = { reachable: true, https: false, hasPhone: false, hasForm: false, copyrightYear: 2015, platform: 'godaddy', builder: true, mobileViewport: false, issues: ['broken page /contact (404)'] };
    const r = computeScore(l);
    const siteReason = r.reasons.find((x) => /weak\/basic website/.test(x));
    expect(siteReason.startsWith(`+${WEIGHTS.site.cap} `)).toBe(true);
  });
});

describe('whyFit', () => {
  it('template uses only collected facts', () => {
    const r = computeScore(idealSmall());
    const s = templateWhyFit(r.facts, r.grade);
    expect(s).toMatch(/Small Lender LLC/);
    expect(s).toMatch(/not running Google Ads/);
    expect(s).toMatch(/35 Google reviews/);
    for (const n of s.match(/\d+/g) || []) expect(JSON.stringify(r.facts)).toContain(n);
  });

  it('C grade has no pitch', () => {
    expect(templateWhyFit({ company: 'X' }, 'C')).toBeNull();
  });

  it('scoreLender writes lender.score without calling Claude when llm:false', async () => {
    const l = await scoreLender(idealSmall(), { llm: false });
    expect(l.score.grade).toBe('A');
    expect(l.score.whySource).toBe('template');
    expect(typeof l.score.whyFit).toBe('string');
    expect(l.stages.score).toBeTruthy();
    expect(l.signals.gbp.reviews).toBe(35); // other data untouched
  });
});
