// New discovery sources and exclusions (offline, trimmed real pages in fixtures/lender/sources):
// HardMoneyHome, Lenderly, PrivateLenderLink funded deals, California DRE threshold brokers, REI-club vendor
// pages, the directory website lookup, and the client / own-site / Lender Board / Miami-Dade blocks.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
process.env.LENDER_CACHE_DIR = path.join(HERE, '..', '..', 'cache', `test-sources-hamza-${process.pid}`);
// Never read a real Lender Board export from tests.
process.env.LENDER_BOARD_KEYS = path.join(os.tmpdir(), `no-lender-board-${process.pid}.json`);

const { parseSitemap, cleanWebsite } = await import('../../src/lender/sources/directoryUtil.js');
const { parseHmhProfile, discoverHmh, HMH_SITEMAP, hmhStateMatch } = await import('../../src/lender/sources/hardmoneyhome.js');
const { parseLenderlyProfile, hqFromText, LENDERLY_SITEMAP, discoverLenderly } = await import('../../src/lender/sources/lenderly.js');
const { parsePllTransaction, loadPllDeals, funderEntry, PLL_TX_SITEMAP } = await import('../../src/lender/sources/pllDeals.js');
const { parseDreList, splitDreAddress, discoverCaDre, DRE_LIST_URL } = await import('../../src/lender/sources/caDre.js');
const { parseVendorListings, isLenderVendor, vendorWebsite, discoverReiClubs, isChallengePage } = await import('../../src/lender/sources/reiclubs.js');
const { matchDirectory, toRecord, dirCore, dirKey, createDirectoryLookup } = await import('../../src/lender/sources/directoryLookup.js');
const { resolveWebsite } = await import('../../src/lender/sources/resolveWebsite.js');
const { activityEvidenceOf, mergeEvidence } = await import('../../src/lender/sources/evidence.js');
const { discoverLenders, buildLender, matchDeals } = await import('../../src/lender/sources/index.js');
const { resolveStates } = await import('../../src/lender/sources/states.js');
const { applyBlocklist, excludedMatch, miamiDadeHq, isMiamiDadeZip, loadLenderBoardKeys, lenderBoardMatch } = await import('../../src/lender/blocklist.js');
const { newLender, BLOCK_REASONS, ACTIVITY_EVIDENCE } = await import('../../src/lender/schema.js');
const { traceFor } = await import('../../src/lender/trace.js');

const FIX = path.join(HERE, '..', 'fixtures', 'lender', 'sources');
const fx = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
const fetcherFor = (map) => {
  const calls = [];
  return { calls, stats: {}, get: async (u) => { calls.push(u); return map[u] ? { url: u, html: map[u] } : null; } };
};
const NOW = new Date('2026-12-11T00:00:00Z');
const ROCK = 'https://www.hardmoneyhome.com/lenders/view/rock-east-group-llc';
const ABS = 'https://lenderly.co/lender/abs-lending/';
const TX_NEW = 'https://privatelenderlink.com/transaction/283890/';
const TX_OLD = 'https://privatelenderlink.com/transaction/28116/';

describe('directory helpers', () => {
  it('reads sitemaps (image locs skipped) and cleans listed websites', () => {
    const s = parseSitemap(fx('lenderly-sitemap.xml'));
    expect(s).toHaveLength(3);
    expect(s[0]).toMatchObject({ url: 'https://lenderly.co/lender/abs-lending/' });
    expect(s.some((x) => /\.(png|webp|jpe?g)$/.test(x.url))).toBe(false);
    expect(parseSitemap(fx('hmh-sitemap-lenders.xml'))[1]).toEqual({ url: ROCK, lastmod: '2025-02-07' });
    expect(cleanWebsite('http://www.rockeastgroup.com?utm_source=hmh')).toBe('http://www.rockeastgroup.com/');
    expect(cleanWebsite('https://www.facebook.com/acme')).toBeNull();
    expect(cleanWebsite('//backflip.mobi/x')).toBeNull();
    expect(cleanWebsite('acmelending.com')).toBe('http://acmelending.com/');
  });
});

describe('HardMoneyHome', () => {
  it('parses a profile: HQ address, phone, own website, states served', () => {
    const p = parseHmhProfile(fx('hmh-profile-rock-east.html'), ROCK);
    expect(p).toMatchObject({
      name: 'Rock East Group LLC', website: 'http://www.rockeastgroup.com/', phone: '(516) 986-1897',
      hq: { city: 'Islandia', state: 'NY', zip: '11788', address: '2929 Expressway Drive North, Suite 310, Islandia, NY 11788' },
      areasServed: ['NY', 'NJ', 'CT', 'FL'],
    });
    expect(p.loanTypes).toMatch(/Fix and Flip/);
    expect(p.description).toMatch(/^Rock East Group LLC is an Islandia, NY based private money lender/);
  });
  it('keeps HQ-state lenders and small regional lenders serving the state', () => {
    const p = parseHmhProfile(fx('hmh-profile-rock-east.html'), ROCK);
    expect(hmhStateMatch(p, new Set(['NY']))).toEqual({ hq: true, state: 'NY' });
    expect(hmhStateMatch(p, new Set(['FL']))).toEqual({ hq: false, state: 'FL' });
    expect(hmhStateMatch(p, new Set(['FL']), 3)).toBeNull();
    expect(hmhStateMatch(p, new Set(['TX']))).toBeNull();
  });
  it('discovers from the sitemap and never requests /listings/', async () => {
    const fetcher = fetcherFor({ [HMH_SITEMAP]: fx('hmh-sitemap-lenders.xml'), [ROCK]: fx('hmh-profile-rock-east.html') });
    const out = [];
    for await (const e of discoverHmh({ states: resolveStates(['NY']), fetcher })) out.push(e);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ company: 'Rock East Group LLC', website: 'http://www.rockeastgroup.com/', sourceProfileUrl: ROCK, discoveredFrom: { source: 'hardmoneyhome', url: ROCK } });
    expect(out[0].phone).toEqual({ value: '(516) 986-1897', source: 'hardmoneyhome', url: ROCK });
    expect(fetcher.calls.some((u) => /\/listings\//.test(u))).toBe(false);
  });
});

describe('Lenderly', () => {
  it('parses a profile: short name, website, HQ from the disclosures, states served', () => {
    const p = parseLenderlyProfile(fx('lenderly-profile-abs.html'), ABS);
    expect(p).toMatchObject({ name: 'ABS Lending', website: 'https://abslending.com/', hq: { city: 'Fort Lauderdale', state: 'FL' }, statesServed: ['FL', 'NY'] });
    expect(p.aliases).toEqual(['Asset Based Solution, LLC']);
  });
  it('reads HQ sentences', () => {
    expect(hqFromText('a hard money lender headquartered in Fort Lauderdale, Florida, founded in 2016')).toEqual({ city: 'Fort Lauderdale', state: 'FL' });
    expect(hqFromText('based in Austin, TX and lending in 30 states')).toEqual({ city: 'Austin', state: 'TX' });
    expect(hqFromText('lends nationwide')).toBeNull();
  });
  it('discovers lenders by HQ / served state', async () => {
    const fetcher = fetcherFor({ [LENDERLY_SITEMAP]: fx('lenderly-sitemap.xml'), [ABS]: fx('lenderly-profile-abs.html') });
    const out = [];
    for await (const e of discoverLenderly({ states: resolveStates(['NY']), fetcher })) out.push(e);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ company: 'ABS Lending', regionState: 'NY', hq: { state: 'FL' }, discoveredFrom: { source: 'lenderly', url: ABS } });
  });
});

describe('PrivateLenderLink funded deals', () => {
  it('parses a transaction page: funder, amount, date, place', () => {
    expect(parsePllTransaction(fx('pll-transaction-283890.html'), TX_NEW)).toEqual({
      url: TX_NEW, title: 'Fix & Flip Loan for Single Family in Hingham, MA', funder: 'Cardinal Capital Group',
      funderProfileUrl: 'https://privatelenderlink.com/profile/cardinal-capital-group/', amount: 1750000, amountText: '$1,750,000',
      date: '2026-08-28', loanType: 'Purchase', propertyType: 'Single Family Residence', city: 'Hingham', state: 'MA',
    });
  });
  it('keeps only deals funded in the window, grouped per funder, as dated evidence', async () => {
    const fetcher = fetcherFor({ [PLL_TX_SITEMAP]: fx('pll-transaction-sitemap.xml'), [TX_NEW]: fx('pll-transaction-283890.html'), [TX_OLD]: fx('pll-transaction-28116.html') });
    const idx = await loadPllDeals({ fetcher, sinceMonths: 24, now: NOW });
    expect(idx.since).toBe('2024-12-11');
    // The 2014 deal (sitemap lastmod 2025-01) is read but dropped by its funding date.
    expect(idx.deals.map((d) => d.url)).toEqual([TX_NEW]);
    const e = funderEntry(idx.byFunder.get('https://privatelenderlink.com/profile/cardinal-capital-group/'), { since: idx.since, now: NOW });
    expect(e.activity).toMatchObject({ loans: 1, source: 'privatelenderlink', lastLoan: '2026-08-28', last90: 0, period: 'funded deals since 2024-12-11', url: TX_NEW });
    expect(e.activityEvidence[0]).toMatchObject({ kind: 'funded_deal', date: '2026-08-28', amount: 1750000, city: 'Hingham', state: 'MA', url: TX_NEW });
    expect(e.activityEvidence[0].detail).toBe('funded $1.75M purchase loan (Single Family Residence) in Hingham, MA on 2026-08-28');
    expect(e.discoveredFrom.source).toBe('pll_deals');
  });
  it('matches deals to a lender by its PLL profile or exact name', async () => {
    const fetcher = fetcherFor({ [PLL_TX_SITEMAP]: fx('pll-transaction-sitemap.xml'), [TX_NEW]: fx('pll-transaction-283890.html') });
    const idx = await loadPllDeals({ fetcher, sinceMonths: 24, now: NOW });
    const byName = newLender({ company: 'Cardinal Capital Group, LLC' });
    expect(matchDeals(idx, byName)).toMatchObject({ method: 'same name' });
    const byProfile = newLender({ company: 'CCG Lending' });
    byProfile.discovery = { sourceProfiles: ['https://privatelenderlink.com/profile/cardinal-capital-group'] };
    expect(matchDeals(idx, byProfile)).toMatchObject({ method: 'PrivateLenderLink profile' });
    expect(matchDeals(idx, newLender({ company: 'Cardinal Lending' }))).toBeNull();
  });
});

describe('California DRE threshold brokers', () => {
  it('splits addresses on the page line breaks and never guesses a city', () => {
    expect(splitDreAddress('1085 TASMAN DR\rSPC 797\rSUNNYVALE, CA 94089')).toMatchObject({ street: '1085 Tasman Dr, Spc 797', city: 'Sunnyvale', state: 'CA', zip: '94089' });
    expect(splitDreAddress('32 EAGLECREEKIRVINE, CA 92618')).toMatchObject({ city: null, state: 'CA', zip: '92618' });
  });
  it('parses firms, license and type; marks individual licensees', () => {
    const rows = parseDreList(fx('dre-threshold-brokers.html'));
    expect(rows).toHaveLength(6);
    expect(rows[0]).toMatchObject({ name: '3C Cox Capital', license: '02045327', type: 'Multi-Lender/Threshold', hq: { city: 'Roseville', state: 'CA', zip: '95747' }, person: false });
    expect(rows.find((r) => /Arrabaca/.test(r.name)).person).toBe(true);
  });
  it('yields firms with license-status evidence, California only', async () => {
    const fetcher = fetcherFor({ [DRE_LIST_URL]: fx('dre-threshold-brokers.html') });
    const none = [];
    for await (const e of discoverCaDre({ states: resolveStates(['TX']), fetcher })) none.push(e);
    expect(none).toHaveLength(0);
    expect(fetcher.calls).toHaveLength(0);
    const out = [];
    const stats = {};
    for await (const e of discoverCaDre({ states: resolveStates(['CA']), fetcher, stats })) out.push(e);
    expect(out).toHaveLength(5);
    expect(stats).toMatchObject({ listed: 6, individuals: 1 });
    expect(out[0].activityEvidence[0]).toMatchObject({ kind: 'license_status', source: 'ca_dre', url: DRE_LIST_URL, license: '02045327' });
    expect(out[0].activityEvidence[0].detail).toMatch(/not a dated loan/);
    expect(out[0].activity).toBeUndefined(); // no invented loan count
  });
});

describe('REI-club vendor pages', () => {
  const URL_ = 'https://www.cincinnatireia.com/VendorListings.aspx';
  it('parses vendor cards and keeps lenders only', () => {
    const v = parseVendorListings(fx('reiclub-cincinnati-vendors.html'), URL_);
    expect(v.map((x) => x.name)).toEqual(['Backflip', 'Counterflow', 'Dayton Capital Partners', 'Spring Garden Lending', 'Spring Valley Bank']);
    const sg = v.find((x) => x.name === 'Spring Garden Lending');
    expect(sg).toMatchObject({ phone: '(614) 208-4261', email: 'oelhagmusa@springgardenlending.com', contact: 'Omar Elhagmusa', hq: { city: 'Columbus', state: 'OH', zip: '43203' } });
    expect(sg.url).toMatch(/VendorListings\.aspx#Anchor\d+$/);
    expect(v.filter(isLenderVendor).map((x) => x.name)).toEqual(['Backflip', 'Dayton Capital Partners', 'Spring Garden Lending', 'Spring Valley Bank']);
  });
  it('takes a listed website only when it fits the name or the listed email', () => {
    expect(vendorWebsite({ name: 'Spring Garden Lending', website: 'https://springgardencapital.com/spring-garden-lending', email: 'x@springgardenlending.com' })).toMatchObject({ how: 'listed link' });
    expect(vendorWebsite({ name: 'Brixel Technologies LLC', website: 'https://gritandpolishcoaching.com/getbrixelapp', email: 'tina@getbrixelapp.com' })).toBeNull();
    expect(vendorWebsite({ name: '3 Shacks Capital Partners LLC', website: 'http://northfloridahardmoney.com/', email: 'rob@3shacks.com' })).toEqual({ website: 'https://3shacks.com/', how: 'domain of the listed email rob@3shacks.com' });
    expect(vendorWebsite({ name: 'Flippin Loan', website: null, email: 'jon.flippinloan@gmail.com' })).toBeNull();
  });
  it('yields lender entries with phone, email and contact, and skips challenge pages', async () => {
    const club = { host: 'www.cincinnatireia.com', name: 'REIA of Greater Cincinnati', state: 'OH', metro: 'Cincinnati' };
    const blocked = { host: 'www.example-reia.com', name: 'Blocked REIA', state: 'OH', metro: 'X' };
    const fetcher = fetcherFor({ [URL_]: fx('reiclub-cincinnati-vendors.html'), 'https://www.example-reia.com/VendorListings.aspx': '<html><head><title>Just a moment...</title></head><body>challenge-platform</body></html>' });
    const stats = {};
    const out = [];
    for await (const e of discoverReiClubs({ states: resolveStates(['OH']), fetcher, clubs: [club, blocked], stats })) out.push(e);
    expect(out.map((e) => e.company)).toEqual(['Backflip', 'Dayton Capital Partners', 'Spring Garden Lending', 'Spring Valley Bank']);
    const sg = out.find((e) => e.company === 'Spring Garden Lending');
    expect(sg).toMatchObject({ regionState: 'OH', email: { value: 'oelhagmusa@springgardenlending.com', source: 'reiclub' }, phone: { value: '(614) 208-4261', source: 'reiclub' } });
    expect(sg.people[0]).toMatchObject({ name: 'Omar Elhagmusa', title: null });
    expect(stats.clubs.find((c) => c.club === 'Blocked REIA')).toMatchObject({ result: 'blocked' });
    expect(isChallengePage('<title>Just a moment...</title>')).toBe(true);
  });
});

describe('directory website lookup (conservative)', () => {
  const rec = (name, website, state, extra = {}) => toRecord({ name, website, url: `https://dir.test/${dirKey(name).replace(/ /g, '-')}`, hq: { state, city: extra.city || null }, areasServed: extra.served || [], aliases: extra.aliases }, 'hardmoneyhome');
  const records = [
    rec('FBC Funding', 'https://rehablender.net/', 'IL'),
    rec('Rock East Group LLC', 'http://www.rockeastgroup.com', 'NY', { city: 'Islandia' }),
    rec('Summit Capital', 'https://summitcap.com', 'CO'),
    rec('Summit Capital', 'https://summitcapitalfl.com', 'FL'),
    rec('Blue Funding', 'https://bluefunding.example', null),
    rec('Directory Only', 'https://www.facebook.com/directoryonly', 'TX'),
  ].filter(Boolean);
  it('needs a matching name AND an agreeing location (or a domain that spells the name)', () => {
    expect(records).toHaveLength(5); // the facebook link is not an own website
    expect(matchDirectory(records, { company: 'FBC FUNDING LLC', state: 'IL' }).found).toMatchObject({ domain: 'rehablender.net' });
    // Same name but HQ elsewhere: rejected (a wrong website is worse than none).
    expect(matchDirectory(records, { company: 'FBC Funding LLC', state: 'TX' }).rejected).toMatch(/based in IL, not TX/);
    // Same name, no location to compare, domain does not spell the name: rejected.
    expect(matchDirectory(records, { company: 'FBC Funding' }).rejected).toMatch(/nothing confirms/);
    // Domain spells the name: accepted without a location.
    expect(matchDirectory(records, { company: 'Blue Funding Inc' }).found).toMatchObject({ domain: 'bluefunding.example' });
    // Two listings, two websites, no state to pick: none.
    expect(matchDirectory(records, { company: 'Summit Capital' }).rejected).toMatch(/several listings/);
    expect(matchDirectory(records, { company: 'Summit Capital LLC', state: 'FL' }).found).toMatchObject({ domain: 'summitcapitalfl.com' });
    // Core-name match needs the same state and city or a spelled domain.
    expect(matchDirectory(records, { company: 'Rock East Group Lending', state: 'NY' }).found).toMatchObject({ domain: 'rockeastgroup.com' });
    expect(matchDirectory(records, { company: 'Unknown Lender', state: 'NY' })).toEqual({ none: true });
    expect(dirCore('easy street capital')).toBe('easy street');
    expect(dirCore('capital funding')).toBeNull();
    // A core of only place / common words names no one company (real case: Texas Private Lender vs Texas Funding Corporation).
    expect(dirCore('texas private lender')).toBeNull();
    expect(matchDirectory([rec('Texas Funding Corporation', 'https://texasfunding.com', 'TX')], { company: 'Texas Private Lender', state: 'TX' })).toEqual({ none: true });
  });
  it('resolveWebsite tries the directories before any search', async () => {
    const directory = { lookup: async (q) => matchDirectory(records, q) };
    const searched = [];
    const info = {};
    const r = await resolveWebsite({ company: 'FBC Funding LLC', state: 'IL' }, { directory, info, search: async (q) => { searched.push(q); return []; } });
    expect(r).toMatchObject({ website: 'https://rehablender.net/', domain: 'rehablender.net', method: 'directory', source: 'hardmoneyhome' });
    expect(searched).toHaveLength(0);
    expect(await resolveWebsite({ company: 'Nobody Lending Co', state: 'IL' }, { directory, search: null, info })).toBeNull();
    expect(info.skippedSearch).toBe(true);
  });
  it('builds the lookup from cached directory pages only', async () => {
    const fetcher = fetcherFor({ [HMH_SITEMAP]: fx('hmh-sitemap-lenders.xml'), [ROCK]: fx('hmh-profile-rock-east.html') });
    const d = createDirectoryLookup({ fetcher, sources: ['hardmoneyhome'] });
    expect((await d.lookup({ company: 'Rock East Group', state: 'NY' })).found).toMatchObject({ domain: 'rockeastgroup.com', phone: '(516) 986-1897', hq: { city: 'Islandia', state: 'NY' } });
    expect(d.info().records).toBe(1);
  });
});

describe('activity evidence ordering (report §3.3)', () => {
  it('orders dated deals > loan counts > license status > site recency', () => {
    expect(ACTIVITY_EVIDENCE).toEqual(['funded_deal', 'loan_count', 'license_status', 'site_recency']);
    const l = newLender({ company: 'X' });
    l.activity = { loans: 12, period: '12 months', byRegion: [{ loans: 12, period: '12 months', source: 'privatelenderlink', url: 'u1', scope: 'Florida (elementix)' }] };
    l.discovery = { activityEvidence: mergeEvidence([{ kind: 'license_status', url: 'dre' }], [{ kind: 'funded_deal', url: 'd1', date: '2026-01-02' }, { kind: 'funded_deal', url: 'd2', date: '2026-10-02' }]) };
    expect(activityEvidenceOf(l).map((e) => `${e.kind}:${e.url}`)).toEqual(['funded_deal:d2', 'funded_deal:d1', 'loan_count:u1', 'license_status:dre']);
  });
  it('buildLender keeps deal evidence, DRE licenses and listed emails', () => {
    const l = buildLender([
      { company: 'Acme Lending LLC', discoveredFrom: { source: 'ca_dre', url: DRE_LIST_URL }, activityEvidence: [{ kind: 'license_status', url: DRE_LIST_URL, license: '1' }], licenses: [{ authority: 'California DRE', license: '1' }], hq: { state: 'CA' } },
      { company: 'Acme Lending', website: 'https://acmelending.com', email: { value: 'Bob@AcmeLending.com', source: 'reiclub', url: 'https://club.test/v#A1' }, discoveredFrom: { source: 'reiclub', url: 'https://club.test/v#A1' } },
    ]);
    expect(l.domain).toBe('acmelending.com');
    expect(l.discovery.activityEvidence[0]).toMatchObject({ kind: 'license_status' });
    expect(l.discovery.licenses).toEqual([{ authority: 'California DRE', license: '1' }]);
    expect(l.contacts.business.emails).toEqual([{ value: 'bob@acmelending.com', source: 'reiclub', url: 'https://club.test/v#A1', status: 'unknown', generic: false }]);
    expect(traceFor(l, 'activity').find((e) => /DRE/.test(e.layer))).toMatchObject({ result: 'found' });
  });
});

describe('exclusions: client, own sites, Lender Board, Miami-Dade', () => {
  it('has the new block reasons', () => {
    expect(BLOCK_REASONS).toEqual(expect.arrayContaining(['excluded', 'lender_board', 'excluded_area']));
  });
  it('blocks our client and our own sites by name or domain', () => {
    expect(excludedMatch('United Lending LLC')).toMatchObject({ why: /client/ });
    expect(excludedMatch('United Lending Partners')).toBeTruthy();
    expect(excludedMatch('United Lending Solutions of Ohio')).toBeNull();
    expect(excludedMatch('Anything', 'https://www.goldsteinlending.com/apply')).toMatchObject({ why: /Goldstein/ });
    expect(excludedMatch('Fund Your Deal')).toBeTruthy();
    const l = applyBlocklist(newLender({ company: 'Goldstein Lending' }), { traceStage: 'discover', lenderBoard: null });
    expect(l.blocked).toBe('excluded');
    expect(traceFor(l, 'blocked')[0]).toMatchObject({ layer: 'Excluded list (our client, our own sites)', result: 'blocked' });
  });
  it('marketplaces and nationals stay blocked by the big-lender list', () => {
    expect(applyBlocklist(newLender({ company: 'LendingTree' }), { lenderBoard: null }).blocked).toBe('not_lender');
    expect(applyBlocklist(newLender({ company: 'BiggerPockets' }), { lenderBoard: null }).blocked).toBe('not_lender');
    expect(applyBlocklist(newLender({ company: 'Kiavi' }), { lenderBoard: null }).blocked).toBe('big_lender');
  });
  it('blocks Florida HQs in Miami-Dade by city or ZIP only', () => {
    expect(isMiamiDadeZip('33132')).toBe(true);
    expect(isMiamiDadeZip('33301')).toBe(false); // Fort Lauderdale (Broward)
    expect(isMiamiDadeZip('33021')).toBe(false); // Hollywood (Broward)
    expect(miamiDadeHq({ city: 'Coral Gables', state: 'FL' })).toMatch(/Coral Gables/);
    expect(miamiDadeHq({ city: 'Miami', state: 'OK' })).toBeNull();
    expect(miamiDadeHq({ address: '100 Biscayne Blvd Suite 1210, Miami, FL 33132', state: 'FL' })).toMatch(/33132/);
    expect(miamiDadeHq({ city: 'Fort Lauderdale', state: 'FL', zip: '33301' })).toBeNull();
    const l = applyBlocklist(newLender({ company: 'Biscayne Hard Money', hq: { city: 'Doral', state: 'FL' } }), { traceStage: 'discover', lenderBoard: null });
    expect(l.blocked).toBe('excluded_area');
    expect(traceFor(l, 'blocked').map((e) => [e.layer, e.result])).toEqual([
      ['Excluded list (our client, our own sites)', 'none'], ['Lender Board (existing list)', 'skipped'], ['Miami-Dade HQ rule (Lender Board area)', 'blocked'],
    ]);
  });
  it('loads a Lender Board export (domains + phones); absent file = no-op', () => {
    expect(loadLenderBoardKeys(path.join(os.tmpdir(), 'surely-missing-lender-board.json'))).toBeNull();
    const file = path.join(os.tmpdir(), `lender-board-${process.pid}.json`);
    fs.writeFileSync(file, JSON.stringify({ domains: ['https://www.knownlender.com/', 'other.com'], phones: ['(305) 555-1234', '+1 954 555 0000'] }));
    try {
      const keys = loadLenderBoardKeys(file);
      expect([...keys.domains]).toEqual(['knownlender.com', 'other.com']);
      expect([...keys.phones]).toEqual(['3055551234', '9545550000']);
      const byDomain = newLender({ company: 'Known Lender', website: 'https://knownlender.com/' });
      expect(lenderBoardMatch(byDomain, keys)).toEqual({ by: 'domain', value: 'knownlender.com' });
      const byPhone = newLender({ company: 'Other Name', contacts: { business: { phones: [{ value: '954-555-0000', e164: '+19545550000' }] } } });
      const l = applyBlocklist(byPhone, { traceStage: 'qualify', lenderBoard: keys });
      expect(l.blocked).toBe('lender_board');
      expect(l.notes.at(-1)).toMatch(/Lender Board \(same phone 9545550000\)/);
      expect(applyBlocklist(newLender({ company: 'New Lender', website: 'https://newlender.com' }), { lenderBoard: keys }).blocked).toBeNull();
    } finally { fs.rmSync(file, { force: true }); }
  });
});

describe('grouping namesakes from nationwide directories', () => {
  it('links a nationwide listing by name only within one state', async () => {
    const { groupEntries } = await import('../../src/lender/sources/index.js');
    const hmh = (company, state, website) => ({ company, website, hq: { state }, discoveredFrom: { source: 'hardmoneyhome', url: `https://x/${state}` } });
    const groups = groupEntries([
      hmh('Summit Capital LLC', 'CO', 'https://summitcap.com'),
      hmh('Summit Capital', 'FL', 'https://summitcapitalfl.com'),
      { company: 'SUMMIT CAPITAL LLC', regionState: 'FL', discoveredFrom: { source: 'sfranalytics', url: 'https://s/fl' } },
      { company: 'Summit Capital', regionState: 'TX', discoveredFrom: { source: 'privatelenderlink', url: 'https://p/tx' } },
    ]);
    const states = groups.map((g) => g.map((e) => e.hq?.state || e.regionState).sort().join(',')).sort();
    // CO listing alone; the FL listing joins the FL recorded lender; the PLL (TX) entry still links by name with
    // the FL recorded lender (other sources keep their name links), so it joins that group.
    expect(states).toEqual(['CO', 'FL,FL,TX']);
  });
});

describe('stopping discovery (cancel or time budget)', () => {
  it('ends a long source crawl at the next request instead of reading every page', async () => {
    const fetcher = fetcherFor({ [HMH_SITEMAP]: fx('hmh-sitemap-lenders.xml'), [ROCK]: fx('hmh-profile-rock-east.html') });
    const logs = [];
    let stop = false;
    const base = fetcher.get;
    fetcher.get = async (u, o) => { const r = await base(u, o); stop = true; return r; }; // stop after the sitemap
    const lenders = await discoverLenders({ states: ['NY'], limit: 50, fetcher, log: (m) => logs.push(m), search: async () => [], sources: ['hardmoneyhome'], shouldStop: () => stop });
    expect(fetcher.calls).toEqual([HMH_SITEMAP]);
    expect(lenders).toEqual([]);
    expect(logs.some((m) => /hardmoneyhome: stopped early/.test(m))).toBe(true);
    expect(logs.some((m) => /failed/.test(m))).toBe(false);
  });
});

describe('discoverLenders with the new sources (offline)', () => {
  it('merges HMH + Lenderly + deals, fills a missing website from the directory, records the trail', async () => {
    const fetcher = fetcherFor({
      [HMH_SITEMAP]: fx('hmh-sitemap-lenders.xml'), [ROCK]: fx('hmh-profile-rock-east.html'),
      [LENDERLY_SITEMAP]: fx('lenderly-sitemap.xml'), [ABS]: fx('lenderly-profile-abs.html'),
      [PLL_TX_SITEMAP]: fx('pll-transaction-sitemap.xml'), [TX_NEW]: fx('pll-transaction-283890.html'), [TX_OLD]: fx('pll-transaction-28116.html'),
    });
    const searched = [];
    const stats = {};
    const lenders = await discoverLenders({
      states: ['NY', 'MA'], limit: 50, fetcher, stats, log: () => {}, search: async (q) => { searched.push(q); return []; },
      sources: ['hardmoneyhome', 'lenderly', 'pll_deals'], includeBlocked: true, now: NOW,
    });
    const rock = lenders.find((l) => l.domain === 'rockeastgroup.com');
    expect(rock).toMatchObject({ company: 'Rock East Group LLC', hq: { city: 'Islandia', state: 'NY' } });
    expect(traceFor(rock, 'website')[0]).toMatchObject({ layer: 'HardMoneyHome lender directory profile page', result: 'found' });
    const abs = lenders.find((l) => l.domain === 'abslending.com');
    expect(abs.discovery.aliases).toContain('Asset Based Solution, LLC');
    // Cardinal Capital Group: from its funded deal in MA (no PLL profile page in this test).
    const cardinal = lenders.find((l) => /Cardinal Capital/.test(l.company));
    expect(cardinal.activity).toMatchObject({ loans: 1, source: 'privatelenderlink', period: expect.stringMatching(/^funded deals since/) });
    expect(cardinal.activity.byRegion[0]).toMatchObject({ lastLoan: '2026-08-28', last90: expect.any(Number) }); // fillRecency() reads these
    expect(cardinal.discovery.activityEvidence[0]).toMatchObject({ kind: 'funded_deal', url: TX_NEW });
    expect(traceFor(cardinal, 'activity')[0]).toMatchObject({ layer: 'PrivateLenderLink funded deals (MA)', result: 'found', url: TX_NEW });
    expect(traceFor(cardinal, 'website').map((e) => e.layer)).toContain('Directory website lookup (HardMoneyHome / Lenderly)');
    expect(stats.bySource).toMatchObject({ hardmoneyhome: 1, lenderly: 1, pll_deals: 1 });
    expect(fetcher.calls.some((u) => /hardmoneyhome\.com\/listings\//.test(u))).toBe(false);
  });
  it('a recorded-loan lender without a website gets it from the HardMoneyHome listing, no search spent', async () => {
    const fetcher = fetcherFor({ [HMH_SITEMAP]: fx('hmh-sitemap-lenders.xml'), [ROCK]: fx('hmh-profile-rock-east.html') });
    // Warm the shared HardMoneyHome index for this fetcher (as the source does when it runs).
    const { loadHmhIndex } = await import('../../src/lender/sources/hardmoneyhome.js');
    await loadHmhIndex({ fetcher });
    const raw = [{ company: 'ROCK EAST GROUP LLC', discoveredFrom: { source: 'sfranalytics', url: 'https://sfranalytics.com/lenders/ny' }, activity: { loans: 7, period: '12 months', source: 'sfranalytics', url: 'https://sfranalytics.com/lenders/ny', scope: 'New York (state)', state: 'NY' }, regionState: 'NY' }];
    const { createDirectoryLookup: mk } = await import('../../src/lender/sources/directoryLookup.js');
    const directory = mk({ fetcher, sources: ['hardmoneyhome'] });
    const l = buildLender(raw);
    expect(l.website).toBeNull();
    const searched = [];
    const r = await resolveWebsite({ company: l.company, state: 'NY' }, { directory, search: async (q) => { searched.push(q); return []; } });
    expect(r).toMatchObject({ domain: 'rockeastgroup.com', method: 'directory', url: ROCK });
    expect(searched).toEqual([]);
  });
});

afterAll(() => {
  const dir = process.env.LENDER_CACHE_DIR;
  if (/[\\/]cache[\\/]test-sources-hamza-\d+$/.test(dir)) fs.rmSync(dir, { recursive: true, force: true });
});
