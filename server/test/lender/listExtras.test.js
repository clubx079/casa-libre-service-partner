// Lead list: completeness ('Data' column + default order) and the sql/006 extra columns.
import { describe, it, expect } from 'vitest';
import { completeness, sortLeads, EXTRA_LIST_COLUMNS } from '../../src/lender/leadView.js';
import { toLeadRow } from '../../src/lender/leadDb.js';
import { newLender } from '../../src/lender/schema.js';

const full = { id: 'a', grade: 'B', points: 60, owner_name: 'Ann Lee', owner_confirmed: true, owner_email: 'ann@x.com', owner_email_status: 'verified', owner_phone: '+13055550100', owner_linkedin: 'https://www.linkedin.com/in/ann', phone: '+13055550101', email: 'info@x.com', reviews: 12, traffic_tier: 'low', loans: 9, whatsapp: '+13055550102' };
const thin = { id: 'b', grade: 'A', points: 95, owner_name: 'Bo Ng', phone: '+13055550103' };

describe('lead list completeness', () => {
  it('counts present fields and confirmed facts', () => {
    expect(completeness(full)).toMatchObject({ have: 9, of: 9, confirmed: 3, missing: [] });
    expect(completeness(thin)).toMatchObject({ have: 2, confirmed: 0 });
    expect(completeness(thin).missing).toContain('owner email');
  });
  it('default order puts the most complete, most confirmed leads first (grade breaks ties)', () => {
    const same = { ...thin, id: 'c', grade: 'C' };
    expect(sortLeads([thin, same, full], 'complete', 1).map((l) => l.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('sql/006 columns on the row', () => {
  it('writes visit band, marketing verdict and WhatsApp', () => {
    const l = newLender({ company: 'X Lending', website: 'https://x.com', domain: 'x.com' });
    l.signals = { ...(l.signals || {}), traffic: { tier: 'low', visitBand: 'under 500' }, marketing: { verdict: 'not marketing' } };
    l.contacts = { ...(l.contacts || {}), business: { emails: [], phones: [], whatsapp: [{ value: '+1 305 555 0102', e164: '+13055550102' }] } };
    const row = toLeadRow(l, { workspaceUuid: 'w' });
    expect(row).toMatchObject({ visit_band: 'under 500 (est.)', marketing: 'not marketing', whatsapp: '+13055550102' });
    expect(EXTRA_LIST_COLUMNS).toEqual(['visit_band', 'marketing', 'whatsapp', 'business_phone', 'business_email', 'business_email_status', 'loan_volume_usd', 'avg_loan_usd', 'meta_pixel']);
  });
});

describe('traffic tier from DataForSEO', async () => {
  const { trafficTier, visitText } = await import('../../src/lender/leadDb.js');
  it('uses the Google estimate when DataForSEO answered', () => {
    const l = { signals: { traffic: { tier: 'none', visitBand: 'under 500' }, dataforseo: { ok: true, organicTraffic: 1234, paidTraffic: 0 } } };
    expect(trafficTier(l)).toBe('medium');
    expect(visitText(l)).toBe('1,234');
  });
  it('falls back to the free estimate', () => {
    const l = { signals: { traffic: { tier: 'low', visitBand: '500-2,000' } } };
    expect(trafficTier(l)).toBe('low');
    expect(visitText(l)).toBe('500-2,000 (est.)');
  });
});

describe('business contacts on the row (sql/007)', () => {
  it('keeps owner and business phone / email apart', () => {
    const l = newLender({ company: 'X', website: 'https://x.com' });
    l.contacts = {
      owner: { phone: { value: '(401) 555-0100', e164: '+14015550100', confidence: 'confirmed' }, email: { value: 'o@x.com', status: 'verified' } },
      business: { phones: [{ value: '(800) 555-0199', type: 'toll_free' }, { value: '(401) 555-0123', e164: '+14015550123', type: 'landline' }], emails: [{ value: 'bad@x.com', status: 'invalid' }, { value: 'info@x.com', status: 'catch_all' }] },
    };
    const row = toLeadRow(l, { workspaceUuid: 'w' });
    expect(row).toMatchObject({ owner_phone: '+14015550100', owner_email: 'o@x.com', business_phone: '+14015550123', business_email: 'info@x.com', business_email_status: 'catch_all' });
  });
});

describe('loan scale (total + average loan)', async () => {
  const { loanScale, parseMoney, moneyShort } = await import('../../src/lender/loanScale.js');
  it('parses money and reads the source notes of older records', () => {
    expect(parseMoney('$3.09M')).toBe(3090000);
    expect(parseMoney('$850K')).toBe(850000);
    expect(moneyShort(181765)).toBe('$182K');
    const l = { activity: { loans: 138, source: 'privatelenderlink', byRegion: [
      { loans: 25, scope: 'Indiana', source: 'sfranalytics', url: 'u1', detail: '#31 in Indiana: 25 loans (12 mo), $5.38M' },
      { loans: 6, scope: 'Ohio', source: 'sfranalytics', url: 'u2', detail: '#40 in Ohio: 6 loans (12 mo), $1.2M' },
    ] } };
    const x = loanScale(l);
    expect(x).toMatchObject({ loans: 25, totalUsd: 5380000, avgUsd: 215200, total: '$5.38M', avg: '$215K', scope: 'Indiana' });
  });
  it('prefers the national figure and returns null without dollar amounts', () => {
    expect(loanScale({ activity: { loans: 10, source: 'privatelenderlink', byRegion: [] } })).toBeNull();
    const l = { activity: { loans: 77, scope: 'national', source: 'sfranalytics', volume: '$12.6M' }, discoveredFrom: [{ source: 'sfranalytics', detail: '#6 in Milwaukee: 90 loans (12 mo), $20M' }] };
    expect(loanScale(l)).toMatchObject({ scope: 'national', loans: 77, total: '$12.6M' });
  });
});
