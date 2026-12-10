// Traffic signal: Common Crawl web-graph rank, finer Wayback counts, tier rules. Offline, real fixtures.
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'lender', 'signals');
const fx = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');

process.env.LENDER_OFFLINE = '1';
process.env.LENDER_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lender-traffic-'));

let cc; let traffic;
beforeAll(async () => {
  cc = await import('../../src/lender/signals/commoncrawl.js');
  traffic = await import('../../src/lender/signals/traffic.js');
});
afterEach(() => cc.setRankIndexForTests(null));

const NOW = new Date('2026-12-10T12:00:00Z');

describe('Common Crawl web graph ranks', () => {
  it('parses a ranks line (reversed domain -> domain)', () => {
    const line = fx('cc-domain-ranks-sample.txt').split('\n').find((l) => l.includes('com.kiavi'));
    expect(cc.parseRankLine(line)).toEqual({ hcPos: 416505, hcVal: 14901387, prPos: 26799, prVal: 1.128951341254125e-6, domain: 'kiavi.com', nHosts: 7 });
    expect(cc.parseRankLine('#harmonicc_pos\t#harmonicc_val')).toBeNull();
    expect(cc.unreverse('uk.co.example')).toBe('example.co.uk');
  });

  it('builds the bucketed index from a real ranks sample and looks domains up', async () => {
    const src = path.join(process.env.LENDER_CACHE_DIR, 'sample-ranks.txt.gz');
    fs.writeFileSync(src, zlib.gzipSync(fx('cc-domain-ranks-sample.txt')));
    const meta = await cc.buildRankIndex({ release: 'cc-test-release', source: src });
    expect(meta.total).toBeGreaterThan(10);
    const kiavi = cc.ccDomainRank('kiavi.com', { release: 'cc-test-release' });
    expect(kiavi).toMatchObject({ hcRank: 416505, prRank: 26799, hosts: 7, linked: true, release: 'cc-test-release' });
    expect(cc.ccDomainRank('www.westportlending.com', { release: 'cc-test-release' }).hcRank).toBe(132030221);
    // tuskercap.com is not in the real graph -> null (not in graph), not undefined
    expect(cc.ccDomainRank('tuskercap.com', { release: 'cc-test-release' })).toBeNull();
    // a release with no index -> undefined (unknown, never a guess)
    expect(cc.ccDomainRank('kiavi.com', { release: 'cc-missing' })).toBeUndefined();
  });

  it('percentile is the share of ranked domains a site beats', () => {
    expect(cc.percentileOf(1, 1000)).toBe(100);
    expect(cc.percentileOf(6_113_507, 145_593_231)).toBeCloseTo(95.801, 2);
    expect(cc.percentileOf(null, 100)).toBeNull();
  });

  it('bucketOf is stable and in range', () => {
    expect(cc.bucketOf('kiavi.com')).toBe(cc.bucketOf('kiavi.com'));
    expect(cc.bucketOf('kiavi.com')).toBeGreaterThanOrEqual(0);
    expect(cc.bucketOf('kiavi.com')).toBeLessThan(cc.BUCKETS);
  });
});

describe('Wayback finer counts (real CDX day lists)', () => {
  it('counts days, last-3-month days and active months', () => {
    expect(traffic.waybackCounts(fx('wayback-days-kiavi.txt'), { now: NOW })).toEqual({ days12m: 46, days3m: 3, months12m: 12 });
    expect(traffic.waybackCounts(fx('wayback-days-westportlending.txt'), { now: NOW })).toEqual({ days12m: 3, days3m: 0, months12m: 3 });
    expect(traffic.waybackCounts('', { now: NOW })).toEqual({ days12m: 0, days3m: 0, months12m: 0 });
  });
});

describe('tier with the Common Crawl rank', () => {
  const META = { release: 'cc-main-2026-sep-oct-nov', total: 145_593_231 };
  const rank = (hcRank) => ({ hcRank, total: META.total, percentile: cc.percentileOf(hcRank, META.total), release: META.release, linked: true });
  const base = { reachable: true, trancoId: '382KL', trancoRank: null, ccRelease: META.release };

  it('Tranco still decides high/medium when ranked', () => {
    expect(traffic.trafficTier({ ...base, trancoRank: 272662, cc: rank(416505) }).tier).toBe('high');
    expect(traffic.trafficTier({ ...base, trancoRank: 984371, cc: rank(5_000_000) }).tier).toBe('medium');
  });

  it('unranked sites are split by CC rank (real ranks of real lenders)', () => {
    const R = traffic.TIER_RULES;
    const t = (r, extra = {}) => traffic.trafficTier({ ...base, cc: r, ...extra }, { now: NOW });
    // rcncapital.com 5,720,918 / limaone.com 6,113,507 (big lenders, not in Tranco top 1M)
    expect(5_720_918 <= R.ccMediumRank).toBe(true);
    expect(t(rank(5_720_918)).tier).toBe('medium');
    // fundedcapital.com 23,111,994 -> low
    expect(t(rank(23_111_994)).tier).toBe('low');
    // westportlending.com 130,365,963 (only isolated pages link to it) -> none
    expect(t(rank(132_030_221)).tier).toBe('none');
    const isolated = t({ ...rank(130_365_963), linked: false });
    expect(isolated.tier).toBe('none');
    expect(isolated.evidence).toMatch(/only isolated pages link to it/);
    // not in the graph at all -> none, and the evidence says so
    const gone = t(null);
    expect(gone.tier).toBe('none');
    expect(gone.evidence).toMatch(/not in the Common Crawl web graph/);
  });

  it('own footprint lifts the CC tier by at most one step', () => {
    const bigSite = { wayback: { ok: true, days12m: 30, days3m: 2, months12m: 11 }, sitemap: { found: true, urls: 610, blogPosts: 300, latestBlogPost: '2026-12-09' } };
    const t = (r) => traffic.trafficTier({ ...base, cc: r, ...bigSite }, { now: NOW });
    expect(t(null).tier).toBe('low');                  // not linked at all, but a large active site
    expect(t(rank(132_030_221)).tier).toBe('low');
    expect(t(rank(23_111_994)).tier).toBe('medium');
    expect(t(rank(23_111_994)).evidence).toMatch(/cc rank \+ footprint/);
  });

  it('evidence names the rank, total and release; no data stays unknown', () => {
    const e = traffic.trafficTier({ ...base, cc: rank(6_113_507) }).evidence;
    expect(e).toMatch(/Common Crawl link rank 6,113,507 of 145\.6M domains \(top 4\.2%, cc-main-2026-sep-oct-nov\)/);
    expect(traffic.trafficTier({ reachable: true }).tier).toBeNull();
    expect(traffic.trafficTier({ reachable: false, cc: rank(100) }).tier).toBe('none');
  });

  it('collectTraffic fills the new fields from the CC index (offline)', async () => {
    cc.setRankIndexForTests({ meta: { ...META, builtAt: 'test' }, rows: [{ domain: 'limaone.com', hcPos: 6_113_507, hcVal: 13893816, prPos: 761947, nHosts: 8 }] });
    const t = await traffic.collectTraffic({ domain: 'limaone.com' }, { siteUrl: 'https://limaone.com', reachable: true });
    expect(t).toMatchObject({ ccRank: 6_113_507, ccDomains: 145_593_231, ccInGraph: true, ccLinked: true, ccRelease: META.release, monthlyVisits: null });
    expect(t.ccPercentile).toBeCloseTo(95.801, 2);
    expect(t.urls.join(' ')).toMatch(/hyperlinkgraph\/cc-main-2026-sep-oct-nov/);
    const none = await traffic.collectTraffic({ domain: 'tuskercap.com' }, { reachable: true });
    expect(none).toMatchObject({ ccRank: null, ccInGraph: false, ccLinked: false, ccPercentile: null });
  });
});
