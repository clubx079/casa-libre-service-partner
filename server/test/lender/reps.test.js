import { describe, it, expect } from 'vitest';
import { timezoneFor, pickBatch, availableByTimezone, nextBatchId, dialRule, leadFlags, pitchFor, callCard, renderCallSheet, BATCH_GRADES } from '../../src/lender/reps.js';

const row = (id, o = {}) => ({ id, company: id, grade: 'B', points: 30, state: 'NY', city: null, phone: '+15125550100', owner_name: null, blocked: null, sales_status: 'new', rep_batch: null, ...o });

describe('time zones', () => {
  it('maps HQ state to its main zone, with cities across the line', () => {
    expect(timezoneFor('ny')).toBe('Eastern');
    expect(timezoneFor('TX')).toBe('Central');
    expect(timezoneFor('TX', 'El Paso')).toBe('Mountain');
    expect(timezoneFor('TN', 'Knoxville')).toBe('Eastern');
    expect(timezoneFor('TN', 'Nashville')).toBe('Central');
    expect(timezoneFor('FL', 'Pensacola')).toBe('Central');
    expect(timezoneFor('AZ')).toBe('Mountain');
    expect(timezoneFor('CA')).toBe('Pacific');
    expect(timezoneFor(null)).toBe('Unknown');
  });
});

describe('batches', () => {
  const rows = [
    row('a', { grade: 'A', points: 60, state: 'CA' }),
    row('b', { grade: 'B', points: 40, state: 'NY', owner_name: 'Bo Lee' }),
    row('c', { grade: 'B', points: 50, state: 'NY' }),
    row('d', { grade: 'B', points: 90, state: 'NY', rep_batch: 'B01-2026-12-10' }), // already batched
    row('e', { grade: 'A', points: 99, state: 'NY', blocked: 'bank' }),
    row('f', { grade: 'A', points: 99, state: 'NY', phone: null }), // no phone
    row('g', { grade: 'A', points: 99, state: 'NY', sales_status: 'called' }), // already worked
    row('h', { grade: 'C', points: 10, state: 'NY' }),
    row('i', { grade: 'A', points: 10, state: 'NJ', phone: null, owner_phone: '+12015550100' }),
  ];

  it('one time zone per batch, best first (grade, named contact, points), never a batched/blocked/worked/phoneless lead', () => {
    expect(pickBatch(rows, { timezone: 'Eastern' })).toEqual({ timezone: 'Eastern', ids: ['i', 'b', 'c'] });
    expect(pickBatch(rows)).toEqual({ timezone: 'Pacific', ids: ['a'] }); // zone of the best lead
    expect(pickBatch(rows, { timezone: 'Eastern', grades: BATCH_GRADES.ABC }).ids).toEqual(['i', 'b', 'c', 'h']);
    expect(pickBatch(rows, { timezone: 'Eastern', size: 2 }).ids).toEqual(['i', 'b']);
    expect(pickBatch(rows, { timezone: 'Mountain' })).toBeNull();
  });

  it('a lead picked once is not picked again', () => {
    const live = rows.map((r) => ({ ...r }));
    const first = pickBatch(live, { timezone: 'Eastern', size: 2 });
    for (const r of live) if (first.ids.includes(r.id)) r.rep_batch = 'B02';
    const second = pickBatch(live, { timezone: 'Eastern', size: 2 });
    expect(second.ids).toEqual(['c']);
    expect(second.ids.some((x) => first.ids.includes(x))).toBe(false);
  });

  it('counts unbatched leads per zone and numbers batches after the highest one', () => {
    expect(availableByTimezone(rows)).toEqual({ Pacific: 1, Eastern: 3 });
    expect(nextBatchId([], new Date('2026-12-11T10:00:00Z'))).toBe('B01-2026-12-11');
    expect(nextBatchId([{ id: 'B01-2026-12-10' }, { id: 'B07-2026-12-11' }], new Date('2026-12-12T10:00:00Z'))).toBe('B08-2026-12-12');
  });
});

describe('flags', () => {
  it('mobile and unknown numbers are dialled by hand; labelled office lines are business lines', () => {
    expect(dialRule({ type: 'mobile' })).toMatchObject({ kind: 'mobile', handDial: true });
    expect(dialRule({ type: 'landline_or_mobile', label: 'mobile' }).handDial).toBe(true);
    expect(dialRule({ type: 'landline_or_mobile' })).toMatchObject({ kind: 'unknown', handDial: true });
    expect(dialRule({ type: 'landline_or_mobile', label: 'office' })).toMatchObject({ kind: 'business', handDial: false });
    expect(dialRule({ type: 'landline' }).handDial).toBe(false);
  });

  it('lead source, DNC, email opt-out and state notes', () => {
    const f = leadFlags({
      hq: { state: 'FL' },
      contacts: { owner: { phone: { value: '(305) 555-0100', type: 'mobile', label: 'mobile' } }, business: { phones: [{ value: '(305) 555-0100' }, { value: '(305) 555-0199', label: 'office' }] } },
      compliance: { emailOptOut: 'No solicitation', callCompliance: 'Business line' },
    });
    expect(f.leadSource).toBe('airosofts_db');
    expect(f.dncStatus).toBe('not_scrubbed');
    expect(f.phones.map((p) => [p.who, p.kind])).toEqual([['direct', 'mobile'], ['office', 'business']]); // same number once
    expect(f.handDial).toBe(true);
    expect(f.emailOptOut).toBe('No solicitation');
    expect(f.notes.join(' ')).toMatch(/Florida/);
    expect(f.notes.join(' ')).toMatch(/National DNC/);
    expect(f.notes).not.toContain('Business line');
    expect(leadFlags({ leadSource: 'rep_sourced', compliance: { dncStatus: 'scrubbed' } })).toMatchObject({ leadSource: 'rep_sourced', dncStatus: 'scrubbed' });
  });
});

describe('pitch', () => {
  it('reads pitch fields in any shape', () => {
    expect(pitchFor({ pitch: { opener: 'Hi', gaps: ['1. No ads: we run ads', { gap: 'No form', fix: 'our form' }] } })).toMatchObject({ opener: 'Hi', gaps: ['No ads: we run ads', 'No form: our form'] });
    expect(pitchFor({ pitchOpener: 'Yo', pitchGaps: '1. A | 2. B' })).toMatchObject({ opener: 'Yo', gaps: ['A', 'B'] });
    expect(pitchFor({ pitch_opener: 'Hey', pitch_gaps: ['X'] }).opener).toBe('Hey');
  });

  it('falls back to gaps we observed, never to facts we do not have', () => {
    const p = pitchFor({ company: 'Acme Lending', decisionMaker: { name: 'Jane Roe' }, signals: { googleAds: { running: false }, site: { hasForm: false, copyrightYear: 2015 } } });
    expect(p.source).toBe('observed signals');
    expect(p.gaps[0]).toMatch(/^No Google Ads/);
    expect(p.gaps.some((g) => /loan application/.test(g))).toBe(true);
    expect(p.gaps.some((g) => /© 2015/.test(g))).toBe(true);
    expect(p.gaps.some((g) => /reviews/i.test(g))).toBe(false); // no review count on the record
    expect(p.opener).toMatch(/^Jane, I looked at Acme Lending's online presence and saw: no Google Ads/);
    expect(pitchFor({ company: 'X', signals: {} })).toEqual({ opener: null, gaps: [], source: null });
  });
});

describe('call sheet', () => {
  const lead = {
    id: 'acme.com', company: 'Acme <Lending>', website: 'https://acme.com', domain: 'acme.com', grade: 'A', points: 60, city: 'Austin', state: 'TX', why_fit: 'Funds loans, no ads.', sales_status: 'new',
    data: {
      company: 'Acme <Lending>', hq: { city: 'Austin', state: 'TX' },
      decisionMaker: { name: 'Jane Roe', title: 'Owner', confirmed: true, sources: [{ source: 'website', url: 'https://acme.com/team' }] },
      contacts: { owner: { email: { value: 'jane@acme.com', status: 'unknown', source: 'published', url: 'https://acme.com/team' }, phone: { value: '(512) 555-0100', type: 'mobile', label: 'mobile', url: 'https://acme.com/team' } }, business: { phones: [{ value: '(512) 555-0199', label: 'office' }], emails: [] } },
      signals: { googleAds: { running: false, url: 'https://adstransparency.google.com/?region=US&domain=acme.com' }, site: { platform: 'wix', builder: true, https: true } },
      pitch: { opener: 'Jane, I looked at Acme...', gaps: ['No Google Ads: managed ads', 'Dated website: new site'] },
      activity: { loans: 12, period: '12 months', url: 'https://privatelenderlink.com/x' },
      compliance: { dncStatus: 'not_scrubbed', emailOptOut: 'Footer: no solicitation' },
      leadSource: 'rep_sourced',
    },
  };

  it('builds the card from the row', () => {
    const c = callCard(lead);
    expect(c).toMatchObject({ company: 'Acme <Lending>', timezone: 'Central', askFor: { name: 'Jane Roe', confirmed: true }, email: { value: 'jane@acme.com', owner: true }, whyFit: 'Funds loans, no ads.' });
    expect(c.activity.text).toMatch(/12 recorded loans in 12 months/);
    expect(c.ads.status).toBe('Not running Google Ads');
    expect(c.website_facts).toContainEqual(['Platform', 'wix']);
  });

  it('renders one escaped card per lead with phones, compliance and a numbered pitch', () => {
    const html = renderCallSheet({ id: 'B01-2026-12-11', timezone: 'Central', created_at: '2026-12-11T10:00:00Z' }, [lead, { id: 'bare.com', company: 'Bare', data: {} }]);
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('Call sheet B01-2026-12-11');
    expect((html.match(/<section class="card">/g) || []).length).toBe(2);
    expect(html).toContain('Acme &lt;Lending&gt;');
    expect(html).not.toContain('Acme <Lending>');
    expect(html).toContain('(512) 555-0100');
    expect(html).toContain('Mobile: dial by hand');
    expect(html).toContain('Email opt-out note: Footer: no solicitation');
    expect(html).toContain('rep_sourced');
    expect(html).toMatch(/<ol><li>No Google Ads: managed ads<\/li><li>Dated website: new site<\/li><\/ol>/);
    expect(html).toContain('Name not found: ask for the owner'); // the bare lead
    expect(html).toContain('No phone on file');
  });

  it('never links a non-http URL', () => {
    const html = renderCallSheet({ id: 'B02' }, [{ id: 'x', company: 'X', website: 'javascript:alert(1)', data: {} }]);
    expect(html).not.toContain('href="javascript');
  });
});
