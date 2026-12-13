import { describe, it, expect, vi, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Keep test caches apart from real runs (server/cache is git-ignored).
process.env.LENDER_CACHE_DIR = path.join(HERE, '..', '..', 'cache', `test-discovery-activity-${process.pid}`);

// Never call Claude or a browser from tests.
const httpJson = vi.fn();
vi.mock('../../src/http.js', async (orig) => ({ ...(await orig()), httpJson: (...a) => httpJson(...a) }));
vi.mock('../../src/browser.js', () => ({ renderPage: vi.fn(async () => null), closeBrowser: async () => {} }));

const { sfraSlug, slugCandidates, buildSfraIndex, createSfraMatcher, namesAgree } = await import('../../src/lender/sources/sfraMatch.js');
const { discoverLenders, absorbEntry } = await import('../../src/lender/sources/index.js');
const { pllStateUrl } = await import('../../src/lender/sources/privatelenderlink.js');
const { parseAaplListing, trimAaplListing, aaplSearchUrl } = await import('../../src/lender/sources/aapl.js');
const { stateFrom } = await import('../../src/lender/sources/states.js');
const { bigLenderMatch, sizeVerdict } = await import('../../src/lender/blocklist.js');
const { qualifyLender, siteLoanClaim } = await import('../../src/lender/qualify.js');
const { newLender } = await import('../../src/lender/schema.js');
const { traceFor, TRACE_RESULTS } = await import('../../src/lender/trace.js');

const FIX = path.join(HERE, '..', 'fixtures', 'lender', 'discovery');
const fx = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
const SITEMAP = 'https://sfranalytics.com/lenders/sitemap.xml';
const SFRA_MIAMI = 'https://sfranalytics.com/lenders/fl/miami-fort-lauderdale-west-palm-beach-fl';
const fetcherFor = (map) => {
  const calls = [];
  return { calls, stats: {}, get: async (u) => { calls.push(u); return map[u] ? { url: u, html: map[u] } : null; } };
};

describe('sfranalytics profile matching (activity for unlisted lenders)', () => {
  it('builds SFR Analytics style slugs and exact name variants', () => {
    expect(sfraSlug('Casa Finance Group, LLC')).toBe('casa-finance-group-llc');
    expect(sfraSlug("M&M Private Lending")).toBe('m-and-m-private-lending');
    const c = slugCandidates(['Soviero Capital']);
    expect(c[0]).toEqual({ slug: 'soviero-capital', exact: true });
    expect(c.map((x) => x.slug)).toContain('soviero-capital-llc');
    // Brand without the generic tail is a weaker, non-exact candidate; one short word is never tried.
    expect(slugCandidates(['Pimlico Capital']).find((x) => x.slug === 'pimlico')).toEqual({ slug: 'pimlico', exact: false });
    expect(slugCandidates(['Summit Capital']).some((x) => x.slug === 'summit')).toBe(false);
  });

  it('indexes profile slugs from the lender sitemap', () => {
    const idx = buildSfraIndex(fx('sfra-sitemap-lenders.xml'));
    expect(idx.get('soviero-capital-llc')).toBe('https://sfranalytics.com/lenders/soviero-capital-llc');
    expect(idx.has('fl')).toBe(false); // state pages are not profiles
    expect(namesAgree('Soviero Capital LLC', ['Soviero Capital'])).toBe(true);
    expect(namesAgree('Pimlico', ['Pimlico Capital'])).toBe(true);
    expect(namesAgree('Soviero Capital LLC', ['Acme Lending'])).toBe(false);
  });

  it('matches by exact name, by brand + state, and rejects mismatches', async () => {
    const fetcher = fetcherFor({
      [SITEMAP]: fx('sfra-sitemap-lenders.xml').replace('</urlset>', '<url><loc>https://sfranalytics.com/lenders/acme-lending-llc</loc></url></urlset>'),
      'https://sfranalytics.com/lenders/soviero-capital-llc': fx('sfra-profile-soviero.html'),
      'https://sfranalytics.com/lenders/pimlico': fx('sfra-profile-pimlico.html'),
      // A wrong page under a matching slug must be rejected by the name check.
      'https://sfranalytics.com/lenders/acme-lending-llc': fx('sfra-profile-soviero.html'),
    });
    const m = createSfraMatcher({ fetcher });
    const sov = await m.match(newLender({ company: 'Soviero Capital LLC', website: 'https://sovierocapital.com' }));
    expect(sov.method).toBe('exact name');
    expect(sov.entry.activity).toMatchObject({ loans: 11, source: 'sfranalytics', scope: 'national' });
    expect(sov.entry.size).toMatchObject({ statesActive: 6, loans12National: 11 });

    const pimFL = newLender({ company: 'Pimlico Capital' }); pimFL.discovery = { regionState: 'FL' };
    expect((await m.match(pimFL)).method).toBe('brand name + state');
    const pimAZ = newLender({ company: 'Pimlico Capital' }); pimAZ.discovery = { regionState: 'AZ' };
    expect((await m.match(pimAZ)).rejected).toMatch(/top states/);

    expect((await m.match(newLender({ company: 'Acme Lending LLC' }))).rejected).toMatch(/differs/);
    expect(await m.match(newLender({ company: 'Nobody Heard Of Lending' }))).toBeNull();
    // The sitemap is fetched once.
    expect(fetcher.calls.filter((u) => u === SITEMAP)).toHaveLength(1);
  });

  it('absorbEntry adds the profile count to the activity regions', () => {
    const l = newLender({ company: 'X', activity: { loans: 40, period: 'Apr 2026 – Jun 2026', source: 'privatelenderlink', url: 'p', scope: 'FL (forecasa)', byRegion: [{ loans: 40, period: 'Apr 2026 – Jun 2026', source: 'privatelenderlink', url: 'p', scope: 'FL (forecasa)' }] } });
    l.discovery = {};
    absorbEntry(l, { discoveredFrom: { source: 'sfranalytics', url: 's' }, activity: { loans: 90, period: '12 months', source: 'sfranalytics', url: 's', scope: 'national' }, size: { statesActive: 3, loans12National: 90 } });
    expect(l.activity.byRegion).toHaveLength(2);
    expect(l.activity.loans).toBe(90);
    expect(l.discovery.size.loans12National).toBe(90);
  });
});

describe('blocklist refinements', () => {
  it('catches truncated and abbreviated names of big lenders', () => {
    expect(bigLenderMatch('Velocity Commercial Capita')?.names[0]).toMatch(/velocity/);
    expect(bigLenderMatch('Foundation Mtg Funding')?.names[0]).toBe('foundation mortgage');
    expect(bigLenderMatch('Lima One Capita')?.names[0]).toBe('lima one');
    expect(bigLenderMatch('Summit Capital')).toBeNull();
    expect(bigLenderMatch('Pacwest Funding INC')).toBeNull();
  });
  it('many states alone is not big without real volume', () => {
    const l = newLender({ company: 'Small Wide LLC' });
    l.discovery = { size: { statesActive: 24, loans12National: 15 } };
    expect(sizeVerdict(l).big).toBe(false);
    l.discovery.size.loans12National = 180;
    expect(sizeVerdict(l).big).toBe(true);
  });
});

describe('own-site loan claims', () => {
  it('reads "N loans funded" statements, largest wins', () => {
    const c = siteLoanClaim([
      { url: 'https://a.test/', text: 'Fix and flip loans. 91+ Loans Funded as of DECEMBER 2026. $38.4M+ lent.' },
      { url: 'https://a.test/about', text: 'We have funded over 1,200 loans since 2009.' },
    ]);
    expect(c).toMatchObject({ loans: 1200, url: 'https://a.test/about' });
    expect(siteLoanClaim([{ url: 'u', text: 'Funded 91+ Loans as of December 2026' }])).toMatchObject({ loans: 91, asOf: 'December 2026' });
    expect(siteLoanClaim([{ url: 'u', text: 'Close in 10 days. 2 loans closed. Rates from 9.99%.' }])).toBeNull();
  });
});

describe('discover + qualify research trail (offline fixtures)', () => {
  const html = (body) => `<html><head><title>t</title></head><body>${body}</body></html>`;
  const pages = {
    'https://sfranalytics.com/lenders/fl': fx('sfra-state-fl.html'),
    [SFRA_MIAMI]: fx('sfra-metro-miami.html'),
    [pllStateUrl(stateFrom('FL'), 'hard-money')]: fx('pll-region-miami-hard-money.html'),
    'https://privatelenderlink.com/profile/soviero-capital-llc/': fx('pll-profile-soviero.html'),
    [SITEMAP]: fx('sfra-sitemap-lenders.xml'),
    'https://sfranalytics.com/lenders/soviero-capital-llc': fx('sfra-profile-soviero.html'),
  };
  const discoverOpts = (extra = {}) => ({
    states: ['FL'], counties: ['Miami-Dade'], limit: 500, log: () => {}, search: async () => [],
    sources: ['sfranalytics', 'privatelenderlink'], sfraProfiles: 'none', ...extra,
  });

  it('leaves an ordered trail per data point, then qualify appends its checks', async () => {
    const lenders = await discoverLenders(discoverOpts({ fetcher: fetcherFor(pages) }));
    const sov = lenders.find((l) => l.domain === 'sovierocapital.com');
    expect(sov.activity).toMatchObject({ loans: 11, source: 'sfranalytics', scope: 'national' });
    for (const e of sov.trace) {
      expect(e.stage).toBe('discover');
      expect(TRACE_RESULTS).toContain(e.result);
      expect(e.layer && e.tool).toBeTruthy();
    }
    const site = traceFor(sov, 'website');
    expect(site.map((e) => [e.layer, e.result])).toEqual(expect.arrayContaining([['privatelenderlink (FL)', 'none'], ['privatelenderlink profile page', 'found']]));
    expect(site.findIndex((e) => e.result === 'found')).toBeLessThan(site.findIndex((e) => /Website resolver/.test(e.layer)));
    expect(site.find((e) => /Website resolver/.test(e.layer))).toMatchObject({ result: 'skipped' });
    expect(traceFor(sov, 'hq').some((e) => e.result === 'found')).toBe(true);
    const act = traceFor(sov, 'activity');
    expect(act.find((e) => e.layer === 'sfranalytics profile (name match)')).toMatchObject({ result: 'found', url: 'https://sfranalytics.com/lenders/soviero-capital-llc' });
    expect(act.at(-1)).toMatchObject({ layer: 'PrivateLenderLink funded deals (profile / name match)', result: 'skipped' });
    const blocked = traceFor(sov, 'blocked').map((e) => e.layer);
    expect(blocked).toEqual(['Excluded list (our client, our own sites)', 'Lender Board (existing list)', 'Miami-Dade HQ rule (Lender Board area)', 'Big-lender / marketplace list', 'Bank / credit-union name rule', 'Non-lender name rule', 'Size rule (recorded loans, states)']);
    // Activity is decided before the block rules run (the size rule needs it).
    const idx = (pred) => sov.trace.findIndex(pred);
    expect(idx((e) => e.layer === 'sfranalytics profile (name match)')).toBeLessThan(idx((e) => e.layer === 'Size rule (recorded loans, states)'));

    // A big lender: blocked by the list, never searched.
    const kiavi = (await discoverLenders(discoverOpts({ fetcher: fetcherFor(pages), includeBlocked: true }))).find((l) => /kiavi/i.test(l.company));
    expect(traceFor(kiavi, 'blocked').find((e) => e.result === 'blocked')).toMatchObject({ result: 'blocked', layer: 'Big-lender / marketplace list' });
    expect(traceFor(kiavi, 'website').find((e) => /resolver/.test(e.layer))).toMatchObject({ result: 'skipped' });

    // Qualify on the lender's own site.
    const siteFetcher = fetcherFor({
      'https://sovierocapital.com/': html('<h1>Soviero Capital</h1><p>Soviero Capital is a direct private lender. We lend our own capital to real estate investors. Bridge loans and fix and flip loans in Florida. We have funded over 70 loans since 2019.</p><a href="/loan-programs">Loan programs</a>'),
      'https://sovierocapital.com/loan-programs': html('<p>Bridge loans, fix and flip and value-add loans up to 65% LTV. Apply now.</p>'),
    });
    sov.website = 'https://sovierocapital.com/';
    await qualifyLender(sov, { fetcher: siteFetcher, render: false, llm: false });
    const q = sov.trace.filter((e) => e.stage === 'qualify');
    expect(sov.trace.findIndex((e) => e.stage === 'qualify')).toBeGreaterThan(sov.trace.findLastIndex((e) => e.stage === 'discover'));
    expect(q.find((e) => e.field === 'website')).toMatchObject({ layer: 'Lender website (read)', result: 'confirmed' });
    expect(q.filter((e) => e.field === 'type').map((e) => [e.layer, e.result])).toEqual([['Qualify rules (site text)', 'found'], ['Claude type check', 'skipped']]);
    // Recorded count stays the headline; the site claim is kept as evidence.
    expect(q.find((e) => e.field === 'activity')).toMatchObject({ result: 'found' });
    expect(sov.activity.source).toBe('sfranalytics');
    expect(q.find((e) => e.layer === 'Qualify type rule')).toMatchObject({ result: 'none' });
    expect(sov.blocked).toBeNull();
    // Re-running qualify replaces its own events, keeps discovery's.
    const n = sov.trace.length;
    await qualifyLender(sov, { fetcher: siteFetcher, render: false, llm: false });
    expect(sov.trace.length).toBe(n);
  });

  it('skips lenders already known (excludeIds) without counting them in the limit', async () => {
    const all = await discoverLenders(discoverOpts({ fetcher: fetcherFor(pages), limit: 5 }));
    expect(all).toHaveLength(5);
    const stats = {};
    const next = await discoverLenders(discoverOpts({ fetcher: fetcherFor(pages), limit: 5, excludeIds: new Set(all.map((l) => l.id)), stats }));
    expect(next).toHaveLength(5);
    expect(next.some((l) => all.some((a) => a.id === l.id))).toBe(false);
    expect(stats.excluded).toBe(5);
  });
});

describe('AAPL member listing pages (website, phone, HQ without a web search)', () => {
  it('parses a listing', () => {
    const k = parseAaplListing(fx('aapl-listing-kingdom.html'));
    expect(k).toMatchObject({ name: 'Kingdom Capital', website: 'http://www.kingdomcapital.fund', phone: '316-322-3572', member: 'Jerod Cox' });
    expect(k.serviceArea).toContain('Nationwide');
    const w = parseAaplListing(fx('aapl-listing-westbay.html'));
    expect(w.hq).toEqual({ city: 'El Segundo', state: 'CA', address: '222 North Pacific Coast Highway Suite 1780, El Segundo, CA 90245' });
    expect(w.website).toBe('http://www.westbayllc.com');
    expect(parseAaplListing('<html><body>nothing</body></html>')).toBeNull();
    expect(trimAaplListing(fx('aapl-listing-westbay.html'))).toContain('acadp-website');
  });
  it('discovery takes the website from the listing and never searches for it', async () => {
    const fetcher = fetcherFor({
      [aaplSearchUrl('TX')]: fx('aapl-search-tx.html'),
      'https://aaplonline.com/directory/perfecto-capital/': fx('aapl-listing-westbay.html').replace(/West Bay Capital, LLC/g, 'Perfecto Capital').replace(/westbayllc\.com/g, 'perfectocapital.com'),
    });
    const searched = [];
    const lenders = await discoverLenders({ states: ['TX'], limit: 500, fetcher, log: () => {}, sources: ['aapl'], search: async (q) => { searched.push(q); return []; } });
    const p = lenders.find((l) => l.company === 'Perfecto Capital');
    expect(p).toMatchObject({ domain: 'perfectocapital.com', id: 'perfectocapital.com', hq: { city: 'El Segundo', state: 'CA' } });
    expect(p.contacts.business.phones[0]).toMatchObject({ e164: '+13102311270', source: 'aapl' });
    expect(searched.some((q) => /perfecto/i.test(q))).toBe(false);
    expect(traceFor(p, 'website').map((e) => [e.layer, e.result])).toEqual([['AAPL member list (TX)', 'none'], ['AAPL member listing page', 'found'], ['Directory website lookup (HardMoneyHome / Lenderly)', 'skipped'], ['Website resolver (web search)', 'skipped']]);
    // A listing that did not load is recorded as failed, then the web search runs.
    const stadia = lenders.find((l) => l.company === 'Stadia Capital Group');
    // The directory lookup has no cached directory pages in this test (skipped), then the web search runs.
    expect(traceFor(stadia, 'website').map((e) => e.result)).toEqual(['none', 'failed', 'skipped', 'none', 'none']);
  });
  it('a small limit is filled with lenders that have a website first', async () => {
    const fetcher = fetcherFor({
      [aaplSearchUrl('TX')]: fx('aapl-search-tx.html'),
      'https://aaplonline.com/directory/perfecto-capital/': fx('aapl-listing-westbay.html').replace(/West Bay Capital, LLC/g, 'Perfecto Capital').replace(/westbayllc\.com/g, 'perfectocapital.com'),
    });
    const stats = {};
    const lenders = await discoverLenders({ states: ['TX'], limit: 1, fetcher, log: () => {}, sources: ['aapl'], search: async () => [], stats });
    const kept = lenders.filter((l) => !l.blocked);
    expect(kept.map((l) => l.company)).toEqual(['Perfecto Capital']);
    expect(stats.noWebsiteUsed).toBe(0);
  });
});

describe('qualify blocks clear pure brokers only', () => {
  const html = (body) => `<html><head><title>t</title></head><body>${body}</body></html>`;
  const fetcherOf = (u, body) => fetcherFor({ [u]: html(body) });
  it('blocks a self-described brokerage that shops many lenders', async () => {
    const l = newLender({ company: 'Shop Loans', website: 'https://shop.test/' });
    await qualifyLender(l, { fetcher: fetcherOf('https://shop.test/', 'Shop Loans is a commercial mortgage brokerage. Our network of over 300 lenders lets us shop your loan and match you with the right lender. We broker bridge loans, DSCR loans and fix and flip financing for real estate investors. Compare offers from multiple lenders with one application.'), render: false, llm: false });
    expect(l.type).toBe('broker');
    expect(l.blocked).toBe('broker');
    expect(traceFor(l, 'blocked')[0]).toMatchObject({ layer: 'Qualify type rule', result: 'blocked' });
  });
  it('keeps a direct lender that runs a broker program', async () => {
    const l = newLender({ company: 'Acme Capital', website: 'https://acme.test/' });
    await qualifyLender(l, { fetcher: fetcherOf('https://acme.test/', 'Acme Capital is a direct private lender. We lend our own capital to real estate investors. Fix and flip and bridge loans. Brokers welcome: we pay referral fees and protect your borrower. Apply now.'), render: false, llm: false });
    expect(l.type).toBe('direct_lender');
    expect(l.blocked).toBeNull();
  });
  it('a lender with recorded loans is not blocked by a namesake site found by web search', async () => {
    const tax = 'La Familia Financial offers tax preparation, bookkeeping and payroll services for families and small businesses. Book your tax appointment today. Insurance and notary services. Our tax professionals file your return. '.repeat(8);
    const rec = { loans: 48, period: '12 months', source: 'privatelenderlink', url: 'https://pll.test/az', scope: 'Arizona (elementix)', byRegion: [{ loans: 48, period: '12 months', source: 'privatelenderlink', url: 'https://pll.test/az', scope: 'Arizona (elementix)' }] };
    const l = newLender({ company: 'La Familia Financial', website: 'https://familia.test/', activity: rec });
    l.discovery = { websiteFrom: 'search (title match)' };
    await qualifyLender(l, { fetcher: fetcherOf('https://familia.test/', tax), render: false, llm: false });
    expect(l.blocked).toBeNull();
    expect(l.website).toBeNull();
    expect(l.discovery.rejectedWebsite).toBe('familia.test');
    expect(traceFor(l, 'website').find((e) => e.layer === 'Namesake check')).toMatchObject({ result: 'rejected' });
    // Same text on a site the directory gave: kept (recorded loans win), not blocked.
    const d = newLender({ company: 'Alta Funding', website: 'https://alta.test/', activity: rec });
    d.discovery = { websiteFrom: 'privatelenderlink' };
    await qualifyLender(d, { fetcher: fetcherOf('https://alta.test/', tax), render: false, llm: false });
    expect(d.type).toBe('not_lender');
    expect(d.blocked).toBeNull();
    expect(traceFor(d, 'blocked')[0].detail).toMatch(/recorded loans outweigh/);
    // Without recorded loans the same site is blocked as before.
    const n = newLender({ company: 'Tax Pros', website: 'https://tax.test/' });
    await qualifyLender(n, { fetcher: fetcherOf('https://tax.test/', tax), render: false, llm: false });
    expect(n.blocked).toBe('not_lender');
    // A lender directory listed it and its own (directory-given) site just says little: kept, not blocked.
    const a = newLender({ company: 'Stadia Capital Group', website: 'https://stadia.test/', discoveredFrom: [{ source: 'aapl', url: 'https://aaplonline.com/directory/stadia-capital-group/' }] });
    a.discovery = { websiteFrom: 'aapl listing' };
    await qualifyLender(a, { fetcher: fetcherOf('https://stadia.test/', tax), render: false, llm: false });
    expect(a.blocked).toBeNull();
    expect(traceFor(a, 'blocked')[0].detail).toMatch(/lender directory/);
  });
  it('records a blocked website and an unreachable one', async () => {
    const l = newLender({ company: 'Walled Lending', website: 'https://walled.test/' });
    await qualifyLender(l, { fetcher: fetcherFor({ 'https://walled.test/': '<html><head><title>Just a moment...</title></head><body>cf</body></html>' }), render: false, llm: false });
    expect(traceFor(l, 'website')[0]).toMatchObject({ result: 'blocked' });
    const g = newLender({ company: 'Gone Lending', website: 'https://gone.test/' });
    await qualifyLender(g, { fetcher: fetcherFor({}), render: false, llm: false });
    expect(traceFor(g, 'website')[0]).toMatchObject({ result: 'failed' });
  });
});

afterAll(() => {
  // Only ever delete our own per-process test folder.
  const dir = process.env.LENDER_CACHE_DIR;
  if (/[\\/]cache[\\/]test-discovery-activity-\d+$/.test(dir)) fs.rmSync(dir, { recursive: true, force: true });
});
