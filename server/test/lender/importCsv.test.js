import { describe, it, expect } from 'vitest';
import { parseCsv, rowToLender, planImport, mergeMissing, buildIndex, findMatch, phone10, rowPhones } from '../../src/lender/importCsv.js';
import { applyImports } from '../../src/lender/leadDb.js';
import { realOwnerEmail } from '../../src/lender/export.js';
import { dmConfirmed } from '../../src/lender/schema.js';

const SRC = 'hamza_manual_2026_12_10';
const base = {
  lead_id: 'FL-001', company: 'M&M Private Lending Group, LLC', contact_name: 'Michael Internoscia', contact_title: 'Principal',
  direct_phone: '(954) 445-4434', direct_phone_type: 'mobile', direct_phone_source: 'https://mmprivatelending.com/about/',
  office_phone: '(305) 899-2201', office_phone_type: 'office', office_phone_source: 'https://mmprivatelending.com/about/',
  email: 'michael@mmprivatelending.com', email_status: 'published', email_source: 'https://mmprivatelending.com/about/', email_opt_out_note: '',
  website: 'https://mmprivatelending.com', linkedin_url: '', hq_city: 'Fort Lauderdale', hq_state: 'FL', timezone: 'Eastern', region: 'florida',
  states_lent_in: 'FL; CO; NY', loan_types: 'hard_money; fix_flip; bridge; multifamily_commercial', company_type: 'direct_lender', nmls_id: '860339', approx_size: '1-5',
  fit_score: '5', fit_reason: 'Two-principal hard-money lender', activity_evidence: 'New 2027 application PDF uploaded Dec 8, 2026',
  pitch_opener: 'Michael, I looked at M&M...', pitch_gaps: '1. No Google Ads: we run campaigns | 2. Dated website (© 2011): new SEO site',
  google_ads_status: 'No Google Ads in the last 30 days', google_ads_live_30d: '0', google_ads_advertiser: '', google_ads_tag_on_site: 'no', google_reviews: 'not checked yet',
  website_score: '7', website_summary: 'GoDaddy builder, © 2011', website_platform: 'GoDaddy builder', website_copyright: '2011', website_pages: '479', website_https: 'yes',
  website_mobile_ready: 'yes', website_load_seconds: '1.8', has_online_form: 'yes', tracking_tools: 'Google Analytics/Tag Manager', chat_widget: 'none', llms_txt: 'no',
  site_quality: 'poor', marketing_notes: 'Footer still says © 2011', call_compliance: 'Has a mobile number: dial by hand only (no autodialer or prerecorded message); scrub against National DNC',
  dnc_status: 'not_scrubbed', verify_status: 'auto_ok', verify_notes: '',
  source_urls: 'https://mmprivatelending.com/; https://mmprivatelending.com/about/; https://mmprivatelending.com/wp-content/uploads/2026/12/App_2027.pdf',
  date_found: '2026-12-09', lead_source: 'airosofts_db', batch_id: '',
};

describe('CSV', () => {
  it('parses quotes, commas, newlines, CRLF and a BOM', () => {
    const rows = parseCsv('﻿a,b,c\r\n1,"x, ""y""",3\r\n"multi\nline",,\r\n\r\n');
    expect(rows).toEqual([{ a: '1', b: 'x, "y"', c: '3' }, { a: 'multi\nline', b: '', c: '' }]);
  });
  it('normalizes phones to 10 digits', () => {
    expect(phone10('+1 (954) 445-4434')).toBe('9544454434');
    expect(phone10('445-4434')).toBe('');
  });
});

describe('row -> lender', () => {
  it('maps the facts, each with its source, and grades fit 5 -> A', () => {
    const { lender: l } = rowToLender(base, { source: SRC });
    expect(l).toMatchObject({ id: 'mmprivatelending.com', domain: 'mmprivatelending.com', company: 'M&M Private Lending Group, LLC', type: 'direct_lender', leadSource: 'airosofts_db' });
    expect(l.hq).toMatchObject({ city: 'Fort Lauderdale', state: 'FL', source: SRC });
    expect(l.products).toEqual(['hard_money', 'fix_flip', 'bridge', 'commercial']);
    expect(l.lendsIn).toEqual(['FL', 'CO', 'NY']);
    expect(l.decisionMaker).toMatchObject({ name: 'Michael Internoscia', title: 'Principal', confirmed: false, firstName: 'Michael' });
    expect(l.decisionMaker.sources[0]).toMatchObject({ source: SRC, url: 'https://mmprivatelending.com/about/' });
    expect(dmConfirmed(l.decisionMaker)).toBe(false); // one source only
    expect(l.contacts.owner.phone).toMatchObject({ e164: '+19544454434', type: 'mobile', label: 'mobile', confidence: 'confirmed', url: 'https://mmprivatelending.com/about/' });
    expect(l.contacts.business.phones).toEqual([expect.objectContaining({ e164: '+13058992201', label: 'office', source: SRC })]);
    expect(realOwnerEmail(l)).toMatchObject({ value: 'michael@mmprivatelending.com', url: 'https://mmprivatelending.com/about/' });
    expect(l.signals.googleAds).toMatchObject({ running: false, recentlyRan: false, url: 'https://adstransparency.google.com/?region=US&domain=mmprivatelending.com' });
    expect(l.signals.site).toMatchObject({ platform: 'godaddy', builder: true, copyrightYear: 2011, https: true, hasForm: true, llmsTxt: false, hasChat: false, pages: 479 });
    expect(l.pitch).toEqual({ opener: 'Michael, I looked at M&M...', gaps: ['No Google Ads: we run campaigns', 'Dated website (© 2011): new SEO site'], source: SRC });
    expect(l.compliance).toMatchObject({ dncStatus: 'not_scrubbed' });
    expect(l.manualResearch[SRC]).toMatchObject({ leadId: 'FL-001', fitScore: 5, nmlsId: '860339', activityUrl: 'https://mmprivatelending.com/wp-content/uploads/2026/12/App_2027.pdf' });
    expect(l.score).toMatchObject({ grade: 'A', initial: 'A', whySource: 'manual' });
    expect(l.score.engine.grade).toMatch(/^[ABC]$/);
    expect(rowToLender({ ...base, fit_score: '4' }).lender.score.grade).toBe('B');
    expect(rowToLender({ ...base, fit_score: '3' }).lender.score.grade).toBe('C');
    expect(rowToLender(base, { gradeMode: 'engine' }).lender.score.grade).toBe(l.score.engine.grade);
  });

  it('records a research-trail event for each imported fact (stage import)', () => {
    const { lender: l } = rowToLender(base, { source: SRC });
    const fields = l.trace.map((e) => e.field);
    for (const f of ['website', 'hq', 'type', 'activity', 'owner', 'owner_phone', 'business_phone', 'owner_email', 'google_ads', 'marketing', 'grade']) expect(fields).toContain(f);
    for (const e of l.trace) expect(e).toMatchObject({ stage: 'import', layer: 'Hamza manual research list', tool: 'import' });
    expect(l.trace.find((e) => e.field === 'owner_phone')).toMatchObject({ result: 'confirmed', url: 'https://mmprivatelending.com/about/' });
  });

  it('never imports a guessed email; generic or other-person addresses are business emails', () => {
    const guess = rowToLender({ ...base, email: 'mi@mmprivatelending.com', email_status: 'unverified' }).lender;
    expect(guess.contacts.owner.email).toBeNull();
    expect(guess.contacts.business.emails).toEqual([]);
    expect(guess.trace.find((e) => e.field === 'owner_email').result).toBe('rejected');
    expect(rowToLender({ ...base, email_source: '' }).lender.contacts.owner.email).toBeNull(); // published needs its page
    const generic = rowToLender({ ...base, email: 'info@mmprivatelending.com' }).lender;
    expect(generic.contacts.owner.email).toBeNull();
    expect(generic.contacts.business.emails[0]).toMatchObject({ value: 'info@mmprivatelending.com', generic: true, url: 'https://mmprivatelending.com/about/' });
    expect(rowToLender({ ...base, email: 'loans@mmprivatelending.com' }).lender.contacts.owner.email).toBeNull();
  });

  it('first names alone are not decision makers; no contact -> direct line is a business phone', () => {
    const l = rowToLender({ ...base, contact_name: 'Stan' }).lender;
    expect(l.decisionMaker).toBeNull();
    expect(l.contacts.owner.phone).toBeNull();
    expect(l.contacts.business.phones.map((p) => p.e164)).toEqual(['+19544454434', '+13058992201']);
    expect(rowToLender({ ...base, contact_name: 'Charles (Charlie) Einsmann' }).lender.decisionMaker.name).toBe('Charles Einsmann');
  });

  it('Google Ads statuses', () => {
    const ads = (s, extra = {}) => rowToLender({ ...base, google_ads_status: s, ...extra }).lender.signals.googleAds;
    expect(ads('Running Google Ads now (3 ads in the last 30 days)', { google_ads_live_30d: '3' })).toMatchObject({ running: true, adCount: 3 });
    expect(ads('Ran Google Ads before; none in the last 30 days')).toMatchObject({ running: false, recentlyRan: true });
    expect(ads('Google Ads tag on site (live status not checked)')).toMatchObject({ running: true, basis: 'site_tag' });
    expect(ads('No Google Ads tag on site (live status not checked)').running).toBeNull();
    expect(ads('Not checked').running).toBeNull();
  });

  it('skips a row without a company', () => {
    expect(rowToLender({ ...base, company: '' })).toEqual({ lender: null, skipped: 'no company name' });
  });
});

describe('de-duplication', () => {
  const ours = [
    { id: 'mmprivatelending.com', domain: 'mmprivatelending.com', website: 'https://www.mmprivatelending.com/', phone: null, grade: 'B', blocked: null },
    { id: 'other.com', domain: 'other.com', phone: '+13055550000', csv: { 'All Business Phones': '(212) 555-0101; (212) 555-0102' }, grade: 'A', blocked: null },
    { id: 'bigbank.com', domain: 'bigbank.com', phone: '+17135550000', grade: 'C', blocked: 'bank' },
  ];

  it('indexes domains and every phone (summary columns, csv lists, record contacts)', () => {
    expect(rowPhones(ours[1])).toEqual(['3055550000', '2125550101', '2125550102']);
    const idx = buildIndex(ours);
    expect(findMatch(idx, rowToLender(base).lender)).toMatchObject({ by: 'domain', row: { id: 'mmprivatelending.com' } });
    const byPhone = rowToLender({ ...base, website: 'https://new.com', office_phone: '212.555.0102', direct_phone: '' }).lender;
    expect(findMatch(idx, byPhone)).toMatchObject({ by: 'phone', row: { id: 'other.com' } });
  });

  it('plans inserts, merges and skips (blocked match, duplicates in the CSV)', () => {
    const csv = [
      base, // domain match -> merge
      { ...base, lead_id: 'FL-002', company: 'Again', website: 'https://mmprivatelending.com/x' }, // same lead twice
      { ...base, lead_id: 'TX-001', company: 'New One', website: 'https://newone.com', direct_phone: '', office_phone: '(512) 555-0111' },
      { ...base, lead_id: 'TX-002', company: 'New One copy', website: 'https://newone-2.com', direct_phone: '', office_phone: '(512) 555-0111' },
      { ...base, lead_id: 'TX-003', company: 'Bank', website: 'https://bigbank.com' },
      { ...base, lead_id: 'TX-004', company: '' },
    ];
    const p = planImport(csv, ours, { source: SRC });
    expect(p.parsed).toBe(6);
    expect(p.merges.map((m) => [m.ref, m.ourId, m.by])).toEqual([['FL-001', 'mmprivatelending.com', 'domain']]);
    expect(p.inserts.map((x) => x.lender.id)).toEqual(['newone.com']);
    expect(p.skipped.map((s) => s.ref)).toEqual(['FL-002', 'TX-002', 'TX-003', 'TX-004']);
    expect(p.skipped.find((s) => s.ref === 'TX-003').reason).toMatch(/blocked \(bank\)/);
  });
});

describe('merge only missing fields', () => {
  const theirs = rowToLender(base, { source: SRC }).lender;
  const ours = {
    id: 'mmprivatelending.com', company: 'M and M Lending', domain: 'mmprivatelending.com', type: 'direct_lender', hq: { city: null, state: 'FL' },
    decisionMaker: { name: 'Michael Internoscia', title: null, confirmed: true, sources: [{ source: 'website', url: 'https://mmprivatelending.com/team' }, { source: 'sunbiz', url: 'https://sunbiz.org/x' }] },
    people: [{ name: 'Michael Internoscia', sources: [{ source: 'website', url: 'https://mmprivatelending.com/team' }] }],
    contacts: { owner: { email: { value: 'mike@mmprivatelending.com', status: 'verified', source: 'smtp' }, phone: null }, business: { emails: [], phones: [{ value: '(305) 899-2201', e164: '+13058992201', source: 'website' }] } },
    signals: { googleAds: { running: true, adCount: 4, url: 'https://adstransparency.google.com/?region=US&domain=mmprivatelending.com' }, site: { platform: 'wordpress', https: true } },
    score: { grade: 'C', points: 12, reasons: [] },
    discoveredFrom: [{ source: 'aapl', url: 'https://aapl.example/x' }],
  };

  it('keeps our values, fills the gaps, keeps both sources', () => {
    const { merged, fields } = mergeMissing(ours, theirs);
    expect(merged.company).toBe('M and M Lending');
    expect(merged.contacts.owner.email.value).toBe('mike@mmprivatelending.com'); // ours (verified) kept
    expect(merged.contacts.business.emails.map((e) => e.value)).toEqual(['michael@mmprivatelending.com']); // theirs kept beside it
    expect(merged.contacts.owner.phone).toMatchObject({ e164: '+19544454434' }); // was empty
    expect(merged.contacts.business.phones).toHaveLength(1); // same office number not added twice
    expect(merged.signals.googleAds).toMatchObject({ running: true, adCount: 4 }); // ours known -> kept
    expect(merged.signals.site).toMatchObject({ platform: 'wordpress', https: true, copyrightYear: 2011, llmsTxt: false });
    expect(merged.score).toMatchObject({ grade: 'C', points: 12 });
    expect(merged.hq).toMatchObject({ state: 'FL', city: 'Fort Lauderdale' });
    expect(merged.decisionMaker.confirmed).toBe(true);
    expect(merged.decisionMaker.title).toBe('Principal');
    expect(merged.decisionMaker.sources.map((s) => s.source)).toEqual(['website', 'sunbiz', SRC]);
    expect(merged.discoveredFrom.map((s) => s.source)).toEqual(['aapl', SRC]);
    expect(merged.pitch.gaps).toHaveLength(2);
    expect(merged.manualResearch[SRC].leadId).toBe('FL-001');
    expect(merged.trace.some((e) => e.stage === 'import')).toBe(true);
    expect(fields).toEqual(expect.arrayContaining(['hq.city', 'decisionMaker.sources', 'decisionMaker.title', 'contacts.owner.phone', 'contacts.business.emails', 'pitch', 'compliance', 'lendsIn', 'products']));
    expect(fields.some((f) => f.startsWith('signals.site ('))).toBe(true);
    expect(fields).not.toContain('signals.googleAds');
    expect(fields).not.toContain('contacts.owner.email');
  });

  it("a different decision maker stays ours; their contact's line becomes a company phone", () => {
    const other = { ...ours, decisionMaker: { name: 'Pat Smith', title: 'CEO', confirmed: true, sources: [] }, people: [], contacts: { owner: { email: null, phone: null }, business: { emails: [], phones: [] } } };
    const { merged } = mergeMissing(other, theirs);
    expect(merged.decisionMaker.name).toBe('Pat Smith');
    expect(merged.contacts.owner.phone).toBeNull();
    expect(merged.contacts.owner.email).toBeNull();
    expect(merged.contacts.business.phones.find((p) => p.e164 === '+19544454434')).toMatchObject({ who: 'Michael Internoscia' });
    expect(merged.people.map((p) => p.name)).toEqual(['Michael Internoscia']);
  });

  it('is idempotent and re-applies stored imports after a run re-sync', () => {
    const once = mergeMissing(ours, theirs).merged;
    const twice = mergeMissing(once, theirs);
    expect(twice.merged).toEqual(once);
    const runLender = { ...ours, pitch: null };
    const n = applyImports([runLender, { id: 'x.com' }], new Map([[ours.id, [{ source: SRC, record: theirs }]]]));
    expect(n).toBe(1);
    expect(runLender.pitch.gaps).toHaveLength(2);
    expect(runLender.imports[0].source).toBe(SRC);
    expect(runLender.score.grade).toBe('C');
  });
});

describe('run re-sync keeps imported research', () => {
  it('keepImports reads the stored imports of the run lenders (workspace scoped) and merges them back', async () => {
    const { leadDb } = await import('../../src/lender/leadDb.js');
    const theirs = rowToLender(base, { source: SRC }).lender;
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(decodeURIComponent(url));
      return { ok: true, status: 200, text: async () => JSON.stringify([{ id: 'mmprivatelending.com', data: { imports: [{ source: SRC, record: theirs }] } }]) };
    };
    const db = leadDb({ env: { LEADFINDER_DB_URL: 'https://db.example.test', LEADFINDER_DB_SECRET_KEY: 'k' }, fetchImpl });
    const lenders = [{ id: 'mmprivatelending.com', company: 'Ours', contacts: { owner: {}, business: { phones: [], emails: [] } } }, { id: 'b.com' }];
    expect(await db.keepImports('w1', lenders)).toBe(1);
    expect(calls[0]).toContain('workspace_uuid=eq.w1');
    expect(calls[0]).toContain('id=in.("mmprivatelending.com","b.com")');
    expect(lenders[0].company).toBe('Ours');
    expect(lenders[0].pitch.source).toBe(SRC);
    expect(lenders[0].imports).toHaveLength(1);
    expect(lenders[1].pitch).toBeUndefined();
  });
});
