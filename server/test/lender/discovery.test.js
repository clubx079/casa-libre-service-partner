import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';


// Keep test caches apart from real runs (server/cache is git-ignored).
process.env.LENDER_CACHE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'cache', `test-discovery-${process.pid}`);

const { parseRobots, robotsAllows } = await import('../../src/lender/sources/fetch.js');
const { parseSfraRanking, parseSfraProfile, parseSfraSitemap } = await import('../../src/lender/sources/sfranalytics.js');
const { parsePllRegion, parsePllProfile, pllStateUrl } = await import('../../src/lender/sources/privatelenderlink.js');
const { parseFfState, parseFfLender, tierOf } = await import('../../src/lender/sources/flipperforce.js');
const { parseAaplList, aaplSearchUrl } = await import('../../src/lender/sources/aapl.js');
const { parseBpState, discoverBiggerpockets } = await import('../../src/lender/sources/biggerpockets.js');
const { placeToEntry } = await import('../../src/lender/sources/maps.js');
const { domainMatchesName, titleMatchesName, pickWebsite } = await import('../../src/lender/sources/resolveWebsite.js');
const { productsFromText } = await import('../../src/lender/sources/products.js');
const { stateFrom, resolveStates } = await import('../../src/lender/sources/states.js');
const { groupEntries, buildLender, discoverLenders, displayName } = await import('../../src/lender/sources/index.js');
const { bigLenderMatch, bankOrCreditUnionByName, nonLenderByName, sizeVerdict, applyBlocklist, BIG_LENDERS } = await import('../../src/lender/blocklist.js');
const { newLender } = await import('../../src/lender/schema.js');

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'lender', 'discovery');
const fx = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');

const SFRA_MIAMI = 'https://sfranalytics.com/lenders/fl/miami-fort-lauderdale-west-palm-beach-fl';

describe('robots.txt', () => {
  it('applies the * group with longest-match wins', () => {
    const rules = parseRobots(`User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nDisallow: /wp-admin/\nAllow: /wp-admin/admin-ajax.php\nDisallow: /business/page/*?\nDisallow: /account$\n`);
    expect(robotsAllows(rules, '/region/usa/florida/')).toBe(true);
    expect(robotsAllows(rules, '/wp-admin/x')).toBe(false);
    expect(robotsAllows(rules, '/wp-admin/admin-ajax.php')).toBe(true);
    expect(robotsAllows(rules, '/business/page/53')).toBe(true);
    expect(robotsAllows(rules, '/business/page/53?x=1')).toBe(false);
    expect(robotsAllows(rules, '/account')).toBe(false);
    expect(robotsAllows(rules, '/account/settings')).toBe(true);
  });
  it('NMLS Consumer Access search paths are disallowed', () => {
    const rules = parseRobots('User-agent: *\nDisallow: /Home.aspx/\nDisallow: /EntityDetails.aspx/');
    expect(robotsAllows(rules, '/Home.aspx/SubSearch?searchText=x')).toBe(false);
  });
});

describe('sfranalytics', () => {
  it('parses a metro ranking (recorded loans)', () => {
    const r = parseSfraRanking(fx('sfra-metro-miami.html'), SFRA_MIAMI);
    expect(r.scope).toBe('metro');
    expect(r.region).toBe('Miami, FL');
    expect(r.dataThrough).toBe('November 24, 2026');
    expect(r.rows).toHaveLength(50);
    const lendyx = r.rows.find((x) => x.name === 'LENDYX LLC');
    expect(lendyx).toMatchObject({ rank: 23, loans12: 54, last90: 16, borrowers: 43, lastLoan: '2026-11-20', sfraType: 'hard money lender', profileUrl: 'https://sfranalytics.com/lenders/lendyx-llc' });
  });
  it('parses a state ranking with its metro links', () => {
    const r = parseSfraRanking(fx('sfra-state-fl.html'), 'https://sfranalytics.com/lenders/fl');
    expect(r.scope).toBe('state');
    expect(r.rows[0]).toMatchObject({ rank: 1, name: 'Kiavi', loans12: 1954 });
    expect(r.metros.map((m) => m.label)).toContain('Miami, FL');
    expect(r.metros.length).toBeGreaterThanOrEqual(5);
  });
  it('parses a lender profile', () => {
    const p = parseSfraProfile(fx('sfra-profile-casa-finance.html'), 'https://sfranalytics.com/lenders/casa-finance-group-llc');
    expect(p).toMatchObject({ name: 'Casa Finance Group LLC', statesActive: 15, loans12: 524, topStates: ['FL', 'TX', 'SC'] });
    expect(p.markets[0].name).toMatch(/^Miami/);
  });
  it('splits the lender sitemap', () => {
    const s = parseSfraSitemap('<loc>https://sfranalytics.com/lenders/fl</loc><loc>https://sfranalytics.com/lenders/fl/jacksonville-fl</loc><loc>https://sfranalytics.com/lenders/212-loans</loc>');
    expect(s.states).toHaveLength(1);
    expect(s.metros).toHaveLength(1);
    expect(s.profiles).toEqual(['https://sfranalytics.com/lenders/212-loans']);
  });
});

describe('privatelenderlink', () => {
  it('parses top lists, local lenders, member cards and funded deals', () => {
    const r = parsePllRegion(fx('pll-region-miami-hard-money.html'), pllStateUrl(stateFrom('FL')));
    const forecasa = r.topLists.find((l) => l.data === 'forecasa');
    expect(forecasa.period).toBe('April 2026 – June 2026');
    expect(forecasa.rows).toHaveLength(20);
    expect(forecasa.rows.find((x) => x.name === 'Alto Capital')).toMatchObject({ alias: 'Equity Lending Solutions LLC', loans: 267 });
    const elementix = r.topLists.find((l) => l.data === 'elementix');
    expect(elementix.rows[0]).toMatchObject({ name: 'Alto Capital', loans: 956 });
    expect(r.localLenders.find((l) => l.name === 'Soviero Capital')).toMatchObject({ location: 'Jupiter, FL' });
    expect(r.cards.length).toBeGreaterThan(20);
    expect(r.county).toBe('Miami Dade County');
    expect(r.deals[0]).toMatchObject({ name: 'Gelt Financial, LLC', profileUrl: 'https://privatelenderlink.com/profile/gelt-financial/' });
    expect(r.metros.length).toBe(8);
  });
  it('reads DSCR top list kind', () => {
    const r = parsePllRegion(fx('pll-region-fl-dscr.html'), 'x');
    expect(r.topLists[0].kind).toBe('dscr');
    expect(r.topLists[0].rows[0]).toMatchObject({ name: 'Lendz Financial', loans: 829 });
  });
  it('parses a member profile (website without utm, phone, HQ)', () => {
    const p = parsePllProfile(fx('pll-profile-soviero.html'), 'https://privatelenderlink.com/profile/soviero-capital-llc/');
    expect(p.website).toBe('https://www.sovierocapital.com/');
    expect(p.phone).toBe('(561) 834-6864');
    expect(p.hq).toMatchObject({ city: 'Jupiter', state: 'FL' });
    expect(productsFromText(p.loanTypes)).toEqual(expect.arrayContaining(['bridge', 'hard_money']));
  });
});

describe('flipperforce', () => {
  it('parses lenders with their size tier', () => {
    const ls = parseFfState(fx('ff-state-texas.html'));
    const by = Object.fromEntries(ls.map((l) => [l.name, l]));
    expect(by['Tusker Capital'].tier).toBe('small_local');
    expect(by['Longhorn Investments'].tier).toBe('large_in_state');
    expect(by['Kiavi'].tier).toBe('national_giant');
    expect(by['Ternus'].tier).toBe('mid_market');
    expect(by['Longhorn Investments'].hq).toBe('Dallas, Texas');
    expect(tierOf('Nationwide Institutional Giants')).toBe('national_giant');
  });
  it('reads the website from a lender page', () => {
    expect(parseFfLender(fx('ff-lender-longhorn.html'))).toEqual({
      website: 'https://www.longhorninvestments.com/',
      linkedin: 'https://www.linkedin.com/company/longhorn-iii-investments',
    });
  });
});

describe('aapl + biggerpockets', () => {
  it('parses AAPL member entries with the member contact', () => {
    const { entries, hasNext } = parseAaplList(fx('aapl-search-tx.html'));
    expect(entries).toHaveLength(25);
    expect(hasNext).toBe(true);
    expect(entries.find((e) => e.name === 'Silliman Private Lending')).toMatchObject({ member: 'Ben Silliman' });
    expect(entries[0].categories).toContain('Private Lender');
    expect(aaplSearchUrl('TX', 2)).toContain('paged=2');
  });
  it('parses BiggerPockets cards and keeps only private lenders', async () => {
    const { total, lenders } = parseBpState(fx('bp-state-tx.html'));
    expect(total).toBe(236);
    expect(lenders.find((l) => l.name === 'Jeremy Dean - CMG Home Loans')).toMatchObject({ person: 'Jeremy Dean', company: 'CMG Home Loans', nmls: '1841865' });
    const html = fx('bp-state-tx.html');
    const fetcher = { get: async (u) => (/page=/.test(u) ? null : { html }) };
    const out = [];
    for await (const e of discoverBiggerpockets({ states: [stateFrom('TX')], fetcher })) out.push(e);
    expect(out.length).toBeGreaterThan(5);
    expect(out.length).toBeLessThan(lenders.length);
    expect(out.find((e) => e.company === 'CMG Home Loans')).toBeUndefined(); // retail ("Conventional & Gov.")
    expect(out.find((e) => e.company === 'Private Mortgage Financing Partners, LLC')).toBeTruthy();
  });
});

describe('maps backup source', () => {
  it('keeps lender-like places and drops banks', () => {
    const e = placeToEntry({ name: 'Acme Hard Money', category: 'Mortgage lender', website: 'https://acmehm.com/', phone: '(305) 555-0100', address: '1 Main St, Miami, FL 33101', mapsUrl: 'https://maps/x', rating: 4.8, reviews: 12 }, 'hard money lender', 'Miami, FL');
    expect(e).toMatchObject({ company: 'Acme Hard Money', hq: { state: 'FL' }, gbp: { reviews: 12 } });
    expect(placeToEntry({ name: 'First Bank', category: 'Bank' }, 'q', 'x')).toBeNull();
  });
});

describe('website resolution', () => {
  it('accepts a domain only when it spells the company', () => {
    expect(domainMatchesName('https://www.lendzfinancial.com/', 'Lendz Financial')).toBe(true);
    expect(domainMatchesName('lendzi.com', 'Lendz Financial')).toBe(false);
    expect(domainMatchesName('casa.finance', 'Casa Finance Group LLC')).toBe(true);
    expect(domainMatchesName('casalending.com', 'Casa Finance Group LLC')).toBe(false);
    expect(domainMatchesName('sovierocapital.com', 'Soviero Capital LLC')).toBe(true);
    expect(domainMatchesName('212loans.com', '212 Loans LLC')).toBe(true);
    expect(domainMatchesName('gtprivatelending.com', 'GT Private Lending')).toBe(true);
    expect(domainMatchesName('easystreetcap.com', 'Easy Street')).toBe(true);
  });
  it('falls back to an exact name in the page title of a home page', () => {
    expect(titleMatchesName('Hard Money Lender | Jacksonville, FL | 3 Shacks Capital', '3 Shacks LLC')).toBe(true);
    const r = pickWebsite([
      { title: '3 SHACKS, LLC. Keystone Heights, FL - BisProfiles', url: 'https://bisprofiles.com/fl/3-shacks-l16000034036' },
      { title: 'Blog about 3 Shacks', url: 'https://news.example.org/2024/05/3-shacks-story' },
      { title: 'Hard Money Lender | Jacksonville, FL | 3 Shacks Capital', url: 'https://www.northfloridahardmoney.com/' },
    ], '3 Shacks LLC');
    expect(r).toMatchObject({ domain: 'northfloridahardmoney.com', method: 'title' });
    expect(pickWebsite([{ title: 'Lendz Financial – Company Insights', url: 'https://compworth.com/company/lendz-financial' }], 'Lendz Financial')).toBeNull();
  });
});

describe('blocklist', () => {
  it('has a solid list of national lenders', () => {
    expect(BIG_LENDERS.length).toBeGreaterThanOrEqual(60);
  });
  it('matches big lenders by name variants and domain', () => {
    for (const n of ['Kiavi', 'Velocity Mortgage Capital', 'Velocity Commercial Capital', 'Anchor Loans', 'RCN Capital LLC', 'Lima One Capital', 'CoreVest Finance', 'Green Box Loans', 'Visio Lending', 'LendingOne', 'Easy Street', 'easy street capital', 'Rocket Mortgage']) {
      expect(bigLenderMatch(n), n).toBeTruthy();
    }
    expect(bigLenderMatch('Whatever LLC', 'https://www.kiavi.com/loans')).toBeTruthy();
    for (const n of ['Soviero Capital LLC', 'LENDYX LLC', 'GT Private Lending', 'Welend', 'Tusker Capital', 'Rocket Capital Lending']) {
      expect(bigLenderMatch(n), n).toBeNull();
    }
  });
  it('detects banks and credit unions by name', () => {
    expect(bankOrCreditUnionByName('Western Alliance Bank')).toBe('bank');
    expect(bankOrCreditUnionByName('First Horizon Bank, N.A.')).toBe('bank');
    expect(bankOrCreditUnionByName('Navy Federal Credit Union')).toBe('credit_union');
    expect(bankOrCreditUnionByName('Hard Money Bankers')).toBeNull();
  });
  it('blocks recorded lenders of record that are not lenders by name', () => {
    for (const n of ['Seminole Cnty', 'Miami-Dade County', 'Walker & Tudhope PA', 'Florida Housing Finance Corp', 'Smith Law Group', 'Equity Trust Company Custodian FBO J Doe']) expect(nonLenderByName(n), n).toBeTruthy();
    for (const n of ['Orange County Hard Money', 'Authority Lending LLC', 'Texas Funding', 'Palermo Lndr LLC']) expect(nonLenderByName(n), n).toBeNull();
    expect(applyBlocklist(newLender({ company: 'Seminole Cnty' })).blocked).toBe('not_lender');
  });
  it('size rule flags very active / multi-state lenders', () => {
    const l = newLender({ company: 'X', activity: { loans: 606, byRegion: [{ loans: 606, period: '12 months', scope: 'Miami, FL metro', state: 'FL' }] } });
    expect(sizeVerdict(l).big).toBe(true);
    const small = newLender({ company: 'Y', activity: { loans: 54, byRegion: [{ loans: 54, period: '12 months', scope: 'Miami, FL metro', state: 'FL' }] } });
    expect(sizeVerdict(small).big).toBe(false);
    small.discovery = { size: { statesActive: 25 } };
    expect(sizeVerdict(small).big).toBe(true);
    const b = applyBlocklist(newLender({ company: 'Velocity Commercial Capital' }));
    expect(b.blocked).toBe('big_lender');
    expect(b.notes[0]).toMatch(/blocklist/);
  });
});

describe('merge', () => {
  it('groups name variants and one domain, keeps every discoveredFrom', () => {
    const e = [
      { company: 'easy street capital', discoveredFrom: { source: 'privatelenderlink', url: 'a' }, activity: { loans: 559, period: '12 months', source: 'privatelenderlink', url: 'a', scope: 'Florida (elementix)' } },
      { company: 'Easy Street', discoveredFrom: { source: 'sfranalytics', url: 'b' }, activity: { loans: 667, period: '12 months', source: 'sfranalytics', url: 'b', scope: 'Florida' } },
      { company: 'Casa Lending', website: 'https://www.casalending.com/', discoveredFrom: { source: 'flipperforce', url: 'c' } },
      { company: 'Casa Finance Group LLC', discoveredFrom: { source: 'sfranalytics', url: 'd' } },
      { company: 'Casa Finance', website: 'https://casa.finance/', discoveredFrom: { source: 'privatelenderlink', url: 'e' } },
      { company: 'Capital Funding Financial', discoveredFrom: { source: 'privatelenderlink', url: 'f' } },
      { company: 'Capital Lending', discoveredFrom: { source: 'aapl', url: 'g' } },
    ];
    const groups = groupEntries(e);
    const names = groups.map((g) => g.map((x) => x.company).sort().join(' + ')).sort();
    expect(names).toContain('Easy Street + easy street capital');
    expect(names).toContain('Casa Lending');
    expect(names).toContain('Capital Funding Financial');
    expect(names).toContain('Capital Lending');
    const es = buildLender(groups.find((g) => g.length === 2 && /easy/i.test(g[0].company)));
    expect(es.discoveredFrom).toHaveLength(2);
    expect(es.activity.loans).toBe(667);
    expect(es.activity.byRegion).toHaveLength(2);
    const casa = buildLender(groups.find((g) => g.some((x) => x.company === 'Casa Finance')));
    expect(casa.domain).toBe('casa.finance');
    expect(casa.id).toBe('casa.finance');
  });
  it('merges numbered vehicles of one sponsor', () => {
    const names = groupEntries(['ATAB 5 LLC', 'ATAB 16 LLC', 'Snap Home Funding I', 'Snap Home Funding', 'Capital Fund 1', 'Capital Fund 2', 'Sky 18 Capital'].map((company) => ({ company })))
      .map((g) => g.map((x) => x.company).join(' + '));
    expect(names).toEqual(['ATAB 5 LLC + ATAB 16 LLC', 'Snap Home Funding I + Snap Home Funding', 'Capital Fund 1', 'Capital Fund 2', 'Sky 18 Capital']);
  });
  it('title-cases ALL CAPS recorded names', () => {
    expect(displayName('LENDYX LLC')).toBe('Lendyx LLC');
    expect(displayName('Soviero Capital LLC')).toBe('Soviero Capital LLC');
  });
});

describe('discoverLenders (offline)', () => {
  it('merges sources, resolves websites, drops big lenders', async () => {
    const pages = {
      'https://sfranalytics.com/lenders/fl': fx('sfra-state-fl.html'),
      [SFRA_MIAMI]: fx('sfra-metro-miami.html'),
      [pllStateUrl(stateFrom('FL'), 'hard-money')]: fx('pll-region-miami-hard-money.html'),
      'https://privatelenderlink.com/profile/soviero-capital-llc/': fx('pll-profile-soviero.html'),
    };
    const fetcher = { get: async (u) => (pages[u] ? { url: u, html: pages[u] } : null), stats: {} };
    const searches = [];
    const search = async (q) => {
      searches.push(q);
      if (/lendyx/i.test(q)) return [{ title: 'Lendyx | Private Lender Miami', url: 'https://www.lendyx.com/' }];
      return [];
    };
    const got = [];
    const stats = {};
    const lenders = await discoverLenders({
      states: ['FL'], counties: ['Miami-Dade'], limit: 500, fetcher, search, stats, log: () => {},
      sources: ['sfranalytics', 'privatelenderlink'], sfraProfiles: 'none', onLender: (l) => got.push(l.id),
    });
    expect(got).toHaveLength(lenders.length);
    const ids = lenders.map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(lenders.find((l) => /kiavi|velocity|lima one|anchor/i.test(l.company))).toBeUndefined();
    const lendyx = lenders.find((l) => l.domain === 'lendyx.com');
    expect(lendyx).toBeTruthy();
    expect(lendyx.company).toBe('Lendyx LLC');
    expect(lendyx.activity).toMatchObject({ loans: 54, source: 'sfranalytics' });
    expect(lendyx.discoveredFrom.map((d) => d.source)).toEqual(expect.arrayContaining(['sfranalytics', 'website_search']));
    const soviero = lenders.find((l) => l.domain === 'sovierocapital.com');
    expect(soviero).toMatchObject({ company: 'Soviero Capital LLC', hq: { city: 'Jupiter', state: 'FL' } });
    expect(soviero.contacts.business.phones[0].e164).toBe('+15618346864');
    expect(stats.blocked.big_lender).toBeGreaterThan(5);
    expect(lenders.every((l) => l.stages.discover)).toBe(true);
    // Big lenders never cost a search.
    expect(searches.some((q) => /kiavi/i.test(q))).toBe(false);
  });
  it('resolves state inputs', () => {
    expect(resolveStates(['fl', 'Texas', 'XX']).map((s) => s.abbr)).toEqual(['FL', 'TX']);
    expect(resolveStates([]).length).toBe(51);
  });
});

afterAll(() => {
  // Only ever delete our own per-process test folder.
  const dir = process.env.LENDER_CACHE_DIR;
  if (/[\\/]cache[\\/]test-discovery-\d+$/.test(dir)) fs.rmSync(dir, { recursive: true, force: true });
});
