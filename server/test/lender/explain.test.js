import { describe, it, expect } from 'vitest';
import { explainLead } from '../../src/lender/explain.js';
import { trace, clearTrace, TRACE_FIELDS, TOOLS } from '../../src/lender/trace.js';

const old = () => ({
  id: 'x.com', company: 'X Capital', website: 'https://x.com/', domain: 'x.com',
  discoveredFrom: [{ source: 'aapl', url: 'https://aapl.org/x', detail: 'member TX' }],
  decisionMaker: { name: 'Al Lane', title: 'CEO', confirmed: true, sources: [{ source: 'aapl', url: 'https://aapl.org/x' }, { source: 'website', url: 'https://x.com/about' }] },
  people: [{ name: 'Al Lane', title: 'CEO', sources: [{ source: 'aapl', url: 'https://aapl.org/x' }, { source: 'website', url: 'https://x.com/about' }] }],
  contacts: { owner: { email: { value: 'al@x.com', status: 'catch_all', source: 'pattern-guess', url: null }, phone: null }, business: { emails: [{ value: 'hello@x.com', status: 'catch_all', source: 'website', url: 'https://x.com/contact' }], phones: [] } },
  signals: { googleAds: { running: false, basis: 'transparency_center', evidence: '0 ads', url: 'https://adstransparency.google.com/?domain=x.com' } },
  notes: ['contacts: domain accepts any address (catch-all): owner email is a guess', 'signals: gbp not checked (maps search failed: timeout)'],
  score: { grade: 'A', points: 80, reasons: ['+15 active'] },
});

describe('explainLead (how each data point was found)', () => {
  it('covers every data point, in a fixed order', () => {
    expect(explainLead(old()).map((r) => r.field)).toEqual(Object.keys(TRACE_FIELDS));
  });

  it('rebuilds steps for older leads and never shows a guessed owner email', () => {
    const rows = Object.fromEntries(explainLead(old()).map((r) => [r.field, r]));
    expect(rows.owner).toMatchObject({ value: 'Al Lane, CEO', outcome: 'confirmed', rebuilt: true });
    expect(rows.owner.steps.map((s) => s.tool)).toContain(TOOLS.fetch);
    expect(rows.owner_email.value).toBeNull();
    expect(rows.owner_email.outcome).toBe('not found');
    expect(rows.owner_email.steps[0]).toMatchObject({ result: 'rejected' });
    expect(rows.owner_email.steps[0].detail).not.toContain('al@x.com');
    expect(rows.google_profile.steps.some((s) => s.result === 'failed')).toBe(true);
    expect(rows.google_ads.outcome).toBe('confirmed');
    expect(rows.owner_phone.steps[0]).toMatchObject({ layer: 'No record', result: 'none' });
  });

  it('uses the recorded trail when the stage recorded it, and rebuilds only the missing stages', () => {
    const l = old();
    trace(l, { stage: 'signals', field: 'google_profile', layer: 'Google Maps search', tool: TOOLS.browser, result: 'blocked', detail: 'captcha' });
    trace(l, { stage: 'grok', field: 'owner', layer: 'Grok bot second opinion', tool: TOOLS.grok, result: 'confirmed', detail: 'agrees' });
    const rows = Object.fromEntries(explainLead(l).map((r) => [r.field, r]));
    expect(rows.google_profile.steps).toHaveLength(1);
    expect(rows.google_profile.steps[0]).toMatchObject({ result: 'blocked' });
    expect(rows.google_profile.steps[0].rebuilt).toBeUndefined();
    // people stage not recorded: its sources are rebuilt, then the recorded Grok step follows
    expect(rows.owner.steps.at(-1)).toMatchObject({ layer: 'Grok bot second opinion', result: 'confirmed' });
    expect(rows.owner.steps.some((s) => s.rebuilt)).toBe(true);
    clearTrace(l, 'grok');
    expect(l.trace.every((e) => e.stage !== 'grok')).toBe(true);
  });

  it('trace never throws and keeps the trail bounded', () => {
    expect(() => trace(null, {})).not.toThrow();
    const l = {};
    for (let i = 0; i < 700; i++) trace(l, { stage: 's', field: 'owner', layer: `L${i}`, result: 'none' });
    expect(l.trace.length).toBe(600);
    trace(l, { stage: 's', field: 'owner', layer: 'x', result: 'weird' });
    expect(l.trace.at(-1).result).toBe('none');
  });
});
