// Free traffic + marketing signals: CrUX buckets, visit band, organic visibility, ad activity, Meta ads (Grok),
// marketing summary, CSV / explain wiring. Offline: real CrUX list samples as fixtures, fake search helpers.
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'lender', 'signals');
const fx = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');

process.env.LENDER_OFFLINE = '1';
process.env.LENDER_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lender-traffic-free-'));

let crux; let traffic; let bands; let organic; let marketing; let ads; let tags; let grok; let schema; let explain; let exp;
beforeAll(async () => {
  crux = await import('../../src/lender/signals/crux.js');
  traffic = await import('../../src/lender/signals/traffic.js');
  bands = await import('../../src/lender/signals/visitBands.js');
  organic = await import('../../src/lender/signals/organic.js');
  marketing = await import('../../src/lender/signals/marketing.js');
  ads = await import('../../src/lender/signals/googleAds.js');
  tags = await import('../../src/lender/signals/tags.js');
  grok = await import('../../src/lender/grok.js');
  schema = await import('../../src/lender/schema.js');
  explain = await import('../../src/lender/explain.js');
  exp = await import('../../src/lender/export.js');
});
afterEach(() => { crux?.setCruxTopForTests(null); crux?.setShardFetcherForTests(null); });

const NOW = new Date('2026-12-11T12:00:00Z');

describe('CrUX lists (real samples)', () => {
  it('keys: host without scheme, path or www', () => {
    expect(crux.cruxKey('https://www.Kiavi.com/loans?x=1')).toBe('kiavi.com');
    expect(crux.cruxKey('app.kiavi.com')).toBe('app.kiavi.com');
    expect(crux.cruxKey('http://casa-libre.com.py:443/')).toBe('casa-libre.com.py');
    expect(crux.cruxKey('')).toBeNull();
    expect(crux.rootKey('app.kiavi.com')).toBe('kiavi.com');
    expect(crux.rootKey('uy.casa-libre.com.py')).toBe('casa-libre.com.py');
  });

  it('shard = first 3 hex chars of sha256(site) (kiavi.com is in the real shard 2ff)', () => {
    expect(crux.shardOf('kiavi.com')).toBe('2ff');
  });

  it('parses the top-1M CSV: best origin per site, subdomains indexed by root', () => {
    const m = crux.parseTopList(fx('crux-top-sample.csv'));
    expect(m.get('zillow.com')).toEqual({ bucket: 1000, origin: 'https://www.zillow.com' });
    expect(m.get('rocketmortgage.com').bucket).toBe(100000);
    expect(m.has('origin')).toBe(false);
    expect(m.roots.get('zillow.com')).toEqual({ bucket: 50000, origin: 'https://identity.zillow.com' });
    expect(m.roots.get('kiavi.com')).toEqual({ bucket: 500000, origin: 'https://app.kiavi.com' });
  });

  it('parses a huntsight shard: month header, 5/10/50 = top 5M/10M/50M', () => {
    const s = crux.parseShard(fx('crux-shard-2ff-sample.txt'));
    expect(s.month).toBe('2026-11');
    expect(s.map.get('kiavi.com')).toBe(5_000_000);
    expect(s.map.get('10hotel.co.uk')).toBe(10_000_000);
    expect(s.map.get('0940792a.index-education.net')).toBe(50_000_000);
  });

  it('labels buckets', () => {
    expect(crux.bucketLabel(1000)).toBe('top 1,000');
    expect(crux.bucketLabel(500000)).toBe('top 500,000');
    expect(crux.bucketLabel(5_000_000)).toBe('top 5M');
    expect(crux.bucketLabel(null)).toBe('not in CrUX');
  });

  it('looks up top 1M, a portal subdomain, the shards, and "not in CrUX"', async () => {
    const top = crux.parseTopList(fx('crux-top-sample.csv'));
    top.delete('kiavi.com');
    crux.setCruxTopForTests(top, '2026-11');
    const shard = fx('crux-shard-2ff-sample.txt');
    crux.setShardFetcherForTests(async (s) => (s === '2ff' ? shard : '#202611\n'));
    const z = await crux.cruxBucket(['zillow.com', 'https://www.zillow.com/']);
    expect(z).toMatchObject({ bucket: 1000, list: 'top1m', inCrux: true, origin: 'https://www.zillow.com', month: '2026-11' });
    const k = await crux.cruxBucket(['kiavi.com']);
    expect(k).toMatchObject({ bucket: 500000, subdomain: true, origin: 'https://app.kiavi.com', inCrux: true });
    // Without the portal row: the root's own shard bucket.
    top.roots.delete('kiavi.com');
    const k2 = await crux.cruxBucket(['kiavi.com', 'https://www.kiavi.com']);
    expect(k2).toMatchObject({ bucket: 5_000_000, list: 'huntsight', label: 'top 5M', inCrux: true, sourceUrl: crux.shardUrl('2ff') });
    const none = await crux.cruxBucket(['tuskercap.com']);
    expect(none).toMatchObject({ bucket: null, inCrux: false, label: 'not in CrUX' });
  });

  it('shared website platforms are never credited with their own popularity', async () => {
    const top = new Map([['wixsite.com', { bucket: 1000, origin: 'https://www.wixsite.com' }]]);
    top.roots = new Map([['wixsite.com', { bucket: 1000, origin: 'https://www.wixsite.com' }]]);
    crux.setCruxTopForTests(top);
    crux.setShardFetcherForTests(async () => '#202611\n');
    const r = await crux.cruxBucket(['wixsite.com', 'https://acme.wixsite.com']);
    expect(r).toMatchObject({ inCrux: false, bucket: null, key: 'acme.wixsite.com' });
  });

  it('unreadable lists = not checked (inCrux null), never "not in CrUX"', async () => {
    crux.setCruxTopForTests(new Map(), '2026-11');
    crux.setShardFetcherForTests(async () => null);
    const r = await crux.cruxBucket(['tuskercap.com']);
    expect(r.inCrux).toBeNull();
    expect(r.error).toBeTruthy();
  });
});

describe('traffic tier with CrUX', () => {
  const linked = (hcRank) => ({ hcRank, total: 145_600_000, percentile: 90, release: 'cc-test', linked: true });
  const C = (bucket, extra = {}) => ({ inCrux: bucket != null, bucket, label: crux.bucketLabel(bucket), month: '2026-11', ...extra });
  const base = { reachable: true, trancoId: 'T1', trancoRank: null };

  it('CrUX decides: top 1M+ high, 5M / 10M medium, 50M low', () => {
    expect(traffic.trafficTier({ ...base, cc: linked(40_000_000), crux: C(1_000_000) }, { now: NOW }).tier).toBe('high');
    expect(traffic.trafficTier({ ...base, cc: linked(40_000_000), crux: C(5_000_000) }, { now: NOW }).tier).toBe('medium');
    expect(traffic.trafficTier({ ...base, cc: linked(5_000_000), crux: C(50_000_000) }, { now: NOW }).tier).toBe('low');
  });

  it('not in CrUX caps the link / footprint tier at low; Tranco can still lift', () => {
    const t = traffic.trafficTier({ ...base, cc: linked(6_000_000), crux: C(null) }, { now: NOW });
    expect(t.tier).toBe('low');
    expect(t.evidence).toMatch(/not in CrUX, capped from medium/);
    expect(t.evidence).toMatch(/not in the Chrome UX Report 2026-11/);
    expect(traffic.trafficTier({ ...base, cc: null, crux: C(null) }, { now: NOW }).tier).toBe('none');
    expect(traffic.trafficTier({ ...base, trancoRank: 272662, cc: linked(400_000), crux: C(5_000_000) }, { now: NOW }).tier).toBe('high');
    expect(traffic.trafficTier({ ...base, trancoRank: 800_000, crux: C(null) }, { now: NOW }).tier).toBe('medium');
  });

  it('CrUX not checked: the old rules, unchanged', () => {
    const a = traffic.trafficTier({ ...base, cc: linked(6_000_000) }, { now: NOW });
    const b = traffic.trafficTier({ ...base, cc: linked(6_000_000), crux: { inCrux: null, error: 'offline' } }, { now: NOW });
    expect(a.tier).toBe('medium');
    expect(b).toEqual(a);
  });

  it('a site that does not load stays none', () => {
    expect(traffic.trafficTier({ ...base, reachable: false, crux: C(1000) }, { now: NOW }).tier).toBe('none');
  });
});

describe('visit band (estimate, calibrated)', () => {
  const C = (bucket, extra = {}) => ({ inCrux: bucket != null, bucket, label: crux.bucketLabel(bucket), month: '2026-11', ...extra });
  it('maps CrUX buckets to labelled ranges with basis and confidence', () => {
    expect(bands.visitBand({ crux: C(null) })).toMatchObject({ visitBand: 'under 500', visitBandLow: 0, visitBandHigh: 500, visitBandConfidence: 'medium' });
    expect(bands.visitBand({ crux: C(50_000_000) })).toMatchObject({ visitBand: '500-2,000', visitBandConfidence: 'medium' });
    expect(bands.visitBand({ crux: C(10_000_000) })).toMatchObject({ visitBand: '2,000-5,000', visitBandConfidence: 'low' });
    expect(bands.visitBand({ crux: C(5_000_000) }).visitBand).toBe('5,000-25,000');
    expect(bands.visitBand({ crux: C(500_000) }).visitBand).toBe('50,000-300,000');
    expect(bands.visitBand({ crux: C(1000) })).toMatchObject({ visitBand: '300,000+', visitBandHigh: null });
    expect(bands.visitBand({ crux: C(5_000_000) }).visitBandBasis).toMatch(/Chrome UX Report 2026-11 top 5M sites; calibrated/);
  });

  it('a portal subdomain or a busier Tranco rank lowers confidence / widens the range', () => {
    expect(bands.visitBand({ crux: C(500_000, { subdomain: true, origin: 'https://app.kiavi.com' }) })).toMatchObject({ visitBandConfidence: 'low' });
    const w = bands.visitBand({ crux: C(5_000_000), trancoRank: 272_662 });
    expect(w).toMatchObject({ visitBand: '5,000-300,000', visitBandConfidence: 'low' });
    expect(w.visitBandBasis).toMatch(/Tranco rank 272,662/);
  });

  it('no CrUX answer: Tranco or Common Crawl, low confidence; nothing -> null; site down -> null', () => {
    expect(bands.visitBand({ crux: { inCrux: null }, trancoRank: 50_000 })).toMatchObject({ visitBand: '300,000+', visitBandConfidence: 'low' });
    expect(bands.visitBand({ cc: { hcRank: 6_000_000, linked: true } }).visitBand).toBe('2,000-25,000');
    expect(bands.visitBand({ cc: { hcRank: 60_000_000, linked: true } }).visitBand).toBe('under 2,000');
    expect(bands.visitBand({ cc: null }).visitBand).toBe('under 500');
    expect(bands.visitBand({}).visitBand).toBeNull();
    expect(bands.visitBand({ reachable: false, crux: C(1000) })).toMatchObject({ visitBand: null, visitBandBasis: 'site does not load' });
  });

  it('the calibration table is consistent with the bands it supports', () => {
    for (const c of bands.CALIBRATION.filter((x) => x.nov != null)) {
      const b = bands.visitBand({ crux: C(c.crux) });
      if (c.crux === 5_000_000 || c.crux == null || c.crux === 50_000_000) expect(c.nov, c.site).toBeLessThanOrEqual(b.visitBandHigh * 1.2);
    }
  });

  it('collectTraffic keeps monthlyVisits null and adds the CrUX + band fields', async () => {
    const top = new Map(); top.roots = new Map();
    crux.setCruxTopForTests(top, '2026-11');
    crux.setShardFetcherForTests(async () => '#202611\nexample-lender.com,50\n');
    traffic.setTrancoForTests(new Map());
    const t = await traffic.collectTraffic({ domain: 'example-lender.com' }, { siteUrl: 'https://www.example-lender.com/', reachable: true });
    expect(t).toMatchObject({ cruxBucket: 50_000_000, cruxChecked: true, cruxLabel: 'top 50M', visitBand: '500-2,000', monthlyVisits: null, tier: 'low' });
    expect(t.urls[0]).toBe(crux.shardUrl(crux.shardOf('example-lender.com')));
  });
});

describe('organic search visibility', () => {
  const lender = { domain: 'gulfcoastcap.com', company: 'Gulf Coast Capital, LLC', hq: { city: 'Tampa', state: 'FL' } };
  const bingAd = (target) => `https://www.bing.com/aclick?ld=x&u=a1${Buffer.from(encodeURIComponent(target)).toString('base64')}&rlid=1`;

  it('builds the fixed money queries + brand query for the market', () => {
    expect(organic.organicQueries(lender).map((q) => q.q)).toEqual([
      'hard money lender Tampa FL', 'private money lender Florida', 'fix and flip loans Tampa', 'DSCR loan Florida', 'Gulf Coast Capital LLC',
    ]);
    expect(organic.organicQueries({ company: 'X Lending', lendsIn: ['TX'] }).map((q) => q.q)).toEqual(['private money lender Texas', 'fix and flip loans Texas', 'DSCR loan Texas', 'X Lending']);
    expect(organic.organicQueries({})).toEqual([]);
  });

  it('ranks the lender domain (subdomains count) and decodes search-ad redirects', () => {
    const res = [{ url: 'https://www.hardmoneyhome.com/x' }, { url: 'https://loans.gulfcoastcap.com/apply' }];
    expect(organic.rankOf(res, 'gulfcoastcap.com')).toBe(2);
    expect(organic.rankOf(res, 'other.com')).toBeNull();
    expect(organic.adTarget(bingAd('https://www.gulfcoastcap.com/fix-flip/?utm_source=bing'))).toBe('https://www.gulfcoastcap.com/fix-flip/?utm_source=bing');
    expect(organic.adTarget('https://duckduckgo.com/y.js?ad_domain=gulfcoastcap.com&x=1')).toBe('https://gulfcoastcap.com');
    expect(organic.adTarget('https://www.gulfcoastcap.com/')).toBeNull();
  });

  it('summarises: best rank, ranking queries, brand first, ads left out of ranks', () => {
    const rows = [
      { q: 'hard money lender Tampa FL', kind: 'money', results: [{ url: bingAd('https://gulfcoastcap.com/'), engine: 'bing' }, { url: 'https://a.com' }, { url: 'https://gulfcoastcap.com/tampa' }] },
      { q: 'private money lender Florida', kind: 'money', results: [{ url: 'https://a.com', engine: 'yahoo' }] },
      { q: 'DSCR loan Florida', kind: 'money', results: null },
      { q: 'Gulf Coast Capital', kind: 'brand', results: [{ url: 'https://www.gulfcoastcap.com/', engine: 'yahoo' }] },
    ];
    const s = organic.summarizeOrganic(rows, 'gulfcoastcap.com', { engine: 'ddgs (free)' });
    expect(s).toMatchObject({ checked: true, bestRank: 2, rankingQueries: 1, moneyQueries: 2, brandFirst: true, brandRank: 1, sponsoredSeen: true, note: 'not Google; free search engine results' });
    expect(s.queries[2]).toMatchObject({ checked: false, rank: null });
    expect(s.engine).toBe('ddgs (free) (bing, yahoo)');
    expect(s.evidence).toMatch(/1 of 2 market searches show the site in the top 2 \(best #2\); brand search: own site first; its own ad shown for: hard money lender Tampa FL/);
  });

  it('caches per query: two lenders in the same city share the searches', async () => {
    const calls = [];
    const search = { name: 'fake', search: async (q) => { calls.push(q); return [{ url: 'https://gulfcoastcap.com/', title: q, engine: 'fake' }]; } };
    const a = await organic.collectOrganic(lender, { search, gapMs: 0 });
    const b = await organic.collectOrganic({ ...lender, domain: 'tampabaylend.com', company: 'Tampa Bay Lend' }, { search, gapMs: 0 });
    expect(a.bestRank).toBe(1);
    expect(b.rankingQueries).toBe(0);
    expect(calls).toHaveLength(6); // 4 shared market queries + 2 brand queries
  });

  it('no helper / no market / search down -> skipped with the reason', async () => {
    expect((await organic.collectOrganic(lender, { search: null })).skipped).toMatch(/no free web search helper/);
    expect((await organic.collectOrganic({ domain: 'x.com' }, { search: { name: 'f', search: async () => [] } })).skipped).toMatch(/no city/);
    const down = await organic.collectOrganic({ ...lender, company: 'Down Lending' , hq: { city: 'Ocala', state: 'FL' } }, { search: { name: 'down', search: async () => null }, gapMs: 0, retryMs: 0 });
    expect(down).toMatchObject({ checked: false, skipped: expect.stringMatching(/returned nothing/) });
  });
});

describe('ads: Google ad activity, tags, Meta (Grok)', () => {
  it('adActivity from the Transparency Center facts', () => {
    const g = ads.combineAds('kiavi.com', { ok: true, count: { count: 12, label: '12 ads' }, rpc: { firstShown: '2026-10-01', lastShown: '2026-12-05', advertisers: ['Kiavi'], lastShownDays: ['2026-12-05', '2026-10-20'] } }, null, { now: NOW });
    expect(g.adActivity).toEqual({ adsCount: 12, firstShown: '2026-10-01', lastShown: '2026-12-05', daysActive: 66, live30d: 1, live30dAtLeast: false, source: 'Google Ads Transparency Center (US)', url: ads.ATC_URL('kiavi.com') });
    expect(ads.combineAds('a.com', { ok: false, error: 'captcha' }, { googleAds: 'AW-1234567890' }).adActivity).toBeUndefined();
    expect(ads.adActivity({ basis: 'site_tag' })).toBeNull();
  });

  it('detects Microsoft UET, TikTok, call tracking (CallRail, Invoca, Marchex) and Snap', () => {
    const t = tags.detectTags('<script src="https://bat.bing.net/bat.js"></script><script>ttq.load("X")</script><script src="//solutions.invocacdn.com/js/invoca-latest.min.js"></script><script src="https://cdn.callrail.com/companies/1/x/swap.js"></script><img src="https://tr.marchex.io/x"><script src="https://sc-static.net/scevent.min.js"></script>');
    expect(t.other).toEqual(expect.arrayContaining(['bing_ads', 'tiktok_pixel', 'invoca', 'callrail', 'marchex', 'snap_pixel']));
  });

  it('Meta Ad Library answer: needs the library URL; inconsistent answers dropped', () => {
    const url = grok.metaAdLibraryUrl('Gulf Coast Capital');
    expect(url).toBe('https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&q=Gulf%20Coast%20Capital');
    expect(grok.metaAdsFinding({ metaAdsRunning: true, metaAdsCount: '3', metaAdsEvidence: '3 active ads', metaAdsSourceUrl: url })).toEqual({ running: true, count: 3, evidence: '3 active ads', url, source: 'grok' });
    expect(grok.metaAdsFinding({ metaAdsRunning: 'false', metaAdsSourceUrl: url })).toMatchObject({ running: false, count: 0 });
    expect(grok.metaAdsFinding({ metaAdsRunning: true, metaAdsSourceUrl: 'https://www.facebook.com/gulfcoast' }).ignored).toMatch(/Ad Library URL/);
    expect(grok.metaAdsFinding({ metaAdsRunning: false, metaAdsCount: 4, metaAdsSourceUrl: url }).ignored).toMatch(/inconsistent/);
    expect(grok.metaAdsFinding({})).toBeNull();
    expect(grok.ITEM_TEMPLATE).toHaveProperty('metaAdsRunning', null);
  });

  it('applyGrokItem stores signals.metaAds, traces it and refreshes the marketing summary', () => {
    const l = schema.newLender({ company: 'Gulf Coast Capital', website: 'https://gulfcoastcap.com', hq: { city: 'Tampa', state: 'FL' } });
    l.signals.googleAds = { running: false, evidence: 'x', url: null, basis: 'transparency_center', adCount: 0 };
    l.signals.marketing = marketing.marketingSummary(l.signals);
    expect(l.signals.marketing.paidSocial).toBeNull();
    const url = grok.metaAdLibraryUrl('Gulf Coast Capital');
    const r = grok.applyGrokItem(l, { ref: l.id, metaAdsRunning: true, metaAdsCount: 2, metaAdsEvidence: '2 active ads', metaAdsSourceUrl: url });
    expect(r.applied).toContain('signals.metaAds');
    expect(l.signals.metaAds).toMatchObject({ running: true, count: 2, url, source: 'grok' });
    expect(l.signals.marketing).toMatchObject({ paidSocial: true, verdict: 'active' });
    expect(l.trace.some((e) => e.field === 'marketing' && e.stage === 'grok')).toBe(true);
    expect(grok.buildGrokJob([l]).task).toMatch(/facebook\.com\/ads\/library/);
  });
});

describe('marketing summary', () => {
  const sig = (extra = {}) => ({
    googleAds: { running: false, basis: 'transparency_center', adCount: 0 },
    tags: { googleAds: false, metaPixel: false, linkedinInsight: false, other: [], ids: { aw: [], ga4: [], gtm: [], ua: [], meta: [], linkedin: [] } },
    gbp: { reviews: 3 }, gbpChecked: true, site: { reachable: true, builder: true, platform: 'Wix' },
    organic: { checked: true, rankingQueries: 0, moneyQueries: 4, bestRank: null, sponsoredSeen: false, sponsoredQueries: [] },
    ...extra,
  });

  it('pixels and call tracking get readable names', () => {
    expect(marketing.adPixelsOf({ googleAds: 'AW-123456789', metaPixel: '123', linkedinInsight: true, other: ['bing_ads', 'callrail', 'hotjar'] }))
      .toEqual(['Google Ads tag AW-123456789', 'Meta Pixel', 'LinkedIn Insight', 'Microsoft Ads (UET)', 'CallRail call tracking']);
    expect(marketing.adPixelsOf(null)).toEqual([]);
  });

  it('basic site, no ads, few reviews -> not marketing (good fit)', () => {
    const m = marketing.marketingSummary(sig());
    expect(m).toMatchObject({ paidSearch: false, paidSocial: null, adPixels: [], organicVisible: false, reviews: 3, siteBasic: true, verdict: 'not marketing' });
    expect(m.evidence).toMatch(/no Google Ads; Meta ads not checked; no ad pixels or call tracking on the site; organic: 0 of 4 market searches; 3 Google reviews; basic website/);
  });

  it('light / active / heavy', () => {
    expect(marketing.marketingSummary(sig({ gbp: { reviews: 20 } })).verdict).toBe('light');
    expect(marketing.marketingSummary(sig({ organic: { checked: true, rankingQueries: 1, moneyQueries: 4, bestRank: 3, sponsoredQueries: [] } })).verdict).toBe('light');
    expect(marketing.marketingSummary(sig({ googleAds: { running: true, adCount: 4, liveAds30d: 2 } })).verdict).toBe('active');
    expect(marketing.marketingSummary(sig({ organic: { checked: true, rankingQueries: 0, moneyQueries: 4, sponsoredSeen: true, sponsoredQueries: ['DSCR loan Florida'] } })))
      .toMatchObject({ paidSearch: true, verdict: 'active' });
    expect(marketing.marketingSummary(sig({ googleAds: { running: true, adCount: 4, liveAds30d: 12 } })).verdict).toBe('heavy');
    expect(marketing.marketingSummary(sig({ gbp: { reviews: 400 } })).verdict).toBe('heavy');
    expect(marketing.marketingSummary(sig({ googleAds: { running: true }, metaAds: { running: true, count: 5 } })).verdict).toBe('heavy');
  });

  it('too little checked -> verdict null', () => {
    expect(marketing.marketingSummary({ googleAds: { running: null } }).verdict).toBeNull();
  });
});

describe('wiring: schema, explain, CSV', () => {
  const lead = () => {
    const l = schema.newLender({ company: 'Gulf Coast Capital', website: 'https://gulfcoastcap.com', hq: { city: 'Tampa', state: 'FL' } });
    l.signals.traffic = { tier: 'low', evidence: 'low (CrUX top 50M)', cruxBucket: 50_000_000, cruxLabel: 'top 50M', cruxChecked: true, cruxMonth: '2026-11', cruxSourceUrl: 'https://raw.githubusercontent.com/k0now/huntsight-data/data/shards/abc.gz',
      visitBand: '500-2,000', visitBandConfidence: 'medium', visitBandBasis: 'Chrome UX Report 2026-11 top 50M sites', monthlyVisits: null };
    l.signals.organic = { checked: true, bestRank: 4, rankingQueries: 1, moneyQueries: 4, brandFirst: true, engine: 'ddgs (free) (yahoo)', evidence: '1 of 4 market searches show the site in the top 8 (best #4); brand search: own site first', queries: [] };
    l.signals.googleAds = { running: false, basis: 'transparency_center', adCount: 0, adActivity: { adsCount: 0 } };
    l.signals.metaAds = { running: false, count: 0, evidence: 'no active ads', url: 'https://www.facebook.com/ads/library/?q=x', source: 'grok' };
    l.signals.marketing = { verdict: 'light', adPixels: ['Meta Pixel'], evidence: 'no Google Ads; Meta Pixel' };
    return l;
  };

  it('new signal defaults exist (null = not checked)', () => {
    const l = schema.newLender({ domain: 'a.com' });
    expect(l.signals).toMatchObject({ organic: null, metaAds: null, marketing: null });
  });

  it('explain shows where the numbers came from', () => {
    const rows = explain.explainLead(lead());
    const t = rows.find((r) => r.field === 'traffic');
    expect(t.value).toBe('low (est. 500-2,000 visits/month)');
    expect(t.steps.map((s) => s.layer)).toEqual(expect.arrayContaining(['Chrome UX Report popularity (public CrUX lists)', 'Estimated monthly visits band', 'Organic search visibility (free search engine, not Google)']));
    expect(t.steps.find((s) => s.layer === 'Estimated monthly visits band').detail).toMatch(/^ESTIMATE 500-2,000 visits\/month \(medium confidence\)/);
    const m = rows.find((r) => r.field === 'marketing');
    expect(m.steps.map((s) => s.layer)).toEqual(expect.arrayContaining(['Meta Ad Library (Grok bot)', 'Marketing summary (ads, pixels, organic, reviews)']));
  });

  it('CSV has the free traffic + marketing columns', () => {
    const cols = Object.fromEntries(exp.CSV_COLUMNS);
    const l = lead();
    const d = {};
    expect(cols.crux_bucket(l, d)).toBe(50_000_000);
    expect(cols.visit_band(l, d)).toBe('500-2,000 (estimate)');
    expect(cols.organic_best_rank(l, d)).toBe(4);
    expect(cols.organic_ranking_queries(l, d)).toBe('1 of 4');
    expect(cols.brand_first(l, d)).toBe('yes');
    expect(cols.meta_ads_running(l, d)).toBe('no');
    expect(cols.google_ads_count(l, d)).toBe(0);
    expect(cols.ad_pixels(l, d)).toBe('Meta Pixel');
    expect(cols.marketing_verdict(l, d)).toBe('light');
    l.signals.traffic = { tier: 'none', cruxChecked: true, cruxBucket: null };
    expect(cols.crux_bucket(l, d)).toBe('not in CrUX');
  });
});
