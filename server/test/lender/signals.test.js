import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'lender', 'signals');
const fx = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');

// Offline + throwaway cache: no test touches the network or the real cache.
process.env.LENDER_OFFLINE = '1';
process.env.LENDER_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lender-signals-'));

let S; let site; let tags; let ads; let gbp; let traffic;
beforeAll(async () => {
  S = await import('../../src/lender/signals/index.js');
  site = await import('../../src/lender/signals/site.js');
  tags = await import('../../src/lender/signals/tags.js');
  ads = await import('../../src/lender/signals/googleAds.js');
  gbp = await import('../../src/lender/signals/gbp.js');
  traffic = await import('../../src/lender/signals/traffic.js');
});

const NOW = new Date('2026-12-10T12:00:00Z');

describe('tags', () => {
  it('finds ids and tools in a real live-page capture (kiavi.com)', () => {
    const live = JSON.parse(fx('kiavi-tagnet.json'));
    const t = tags.detectTags(live.scripts, live.requests.join('\n'));
    expect(t.googleAds).toBeTruthy(); // AW id itself lives in the GTM container; live requests show the conversion call
    expect(t.ga4).toMatch(/^G-/);
    expect(t.gtm).toMatch(/^GTM-/);
    expect(t.metaPixel).toBeTruthy();
    expect(t.linkedinInsight).toBeTruthy();
    expect(t.other).toEqual(expect.arrayContaining(['segment', 'hubspot']));
  });

  it('a plain small-lender homepage has no ad tags', () => {
    const t = tags.detectTags(fx('gtprivatelending-home.html'));
    expect(t.googleAds).toBe(false);
    expect(t.metaPixel).toBe(false);
  });

  it('detects gtag snippets, Meta pixel ids and conversion-only tags', () => {
    const html = `<script async src="https://www.googletagmanager.com/gtag/js?id=G-ABC123XYZ9"></script>
      <script>gtag('config','AW-123456789'); fbq('init', '1234567890123'); _linkedin_partner_id = "556677";</script>
      <script src="https://cdn.callrail.com/companies/1/2/swap.js"></script>`;
    const t = tags.detectTags(html);
    expect(t).toMatchObject({ googleAds: 'AW-123456789', ga4: 'G-ABC123XYZ9', metaPixel: '1234567890123', linkedinInsight: '556677' });
    expect(t.other).toContain('callrail');
    expect(tags.detectTags('<img src="https://www.googleadservices.com/pagead/conversion/99/">').googleAds).toBe('conversion-tag');
  });
});

describe('site quality', () => {
  it('real small lender homepage: form, no phone, custom platform', () => {
    const r = site.analyzeSite({ pages: [{ kind: 'home', url: 'https://gtprivatelending.com/', status: 200, html: fx('gtprivatelending-home.html') }] }, { now: NOW });
    expect(r.reachable).toBe(true);
    expect(r.https).toBe(true);
    expect(r.hasForm).toBe(true);
    expect(r.hasPhone).toBe(false);
    expect(r.issues).toContain('no phone number shown');
    expect(r.mobileViewport).toBe(true);
  });

  it('parked / ad-feed domain is not a reachable lender site (welend.com as seen 2026-12-10)', () => {
    const r = site.analyzeSite({ pages: [{ kind: 'home', url: 'https://www.welend.com/', status: 200, html: fx('welend-parked.html') }] });
    expect(r.reachable).toBe(false);
    expect(r.parked).toBe(true);
  });

  it('big lender homepage: phone, apply flow, HubSpot CMS, current copyright', () => {
    const r = site.analyzeSite({ pages: [{ kind: 'home', url: 'https://www.kiavi.com/', status: 200, html: fx('kiavi-home.html') }] }, { now: NOW });
    expect(r.hasPhone).toBe(true);
    expect(r.hasApply).toBe(true);
    expect(r.platform).toBe('hubspot_cms');
    expect(r.copyrightYear).toBeGreaterThanOrEqual(2025);
  });

  it('platforms, copyright, broken pages, http, unreachable', () => {
    expect(site.detectPlatform('<link href="https://static.wixstatic.com/x.css">')).toBe('wix');
    expect(site.detectPlatform('<script src="https://img1.wsimg.com/x.js">')).toBe('godaddy');
    expect(site.detectPlatform('<link href="/wp-content/themes/a.css">')).toBe('wordpress');
    expect(site.copyrightYear('© 2009 - 2019 Acme Lending LLC')).toBe(2019);
    expect(site.copyrightYear('Copyright 2017. All rights reserved')).toBe(2017);
    const html = '<html><head></head><body><p>Hard money loans for investors.</p>©2018 Acme</body></html>';
    const r = site.analyzeSite({ pages: [
      { kind: 'home', url: 'http://acme.com/', status: 200, html },
      { kind: 'contact', url: 'http://acme.com/contact', requested: 'http://acme.com/contact', status: 404, html: 'nf' },
    ] }, { now: NOW });
    expect(r.https).toBe(false);
    expect(r.issues).toEqual(expect.arrayContaining(['no SSL (site served over http)', 'no mobile viewport tag', 'copyright year 2018 (stale)', 'broken page http://acme.com/contact (404)']));
    const u = site.analyzeSite({ pages: [], tried: [{ url: 'https://dead.com/', status: 0, error: 'ENOTFOUND' }] });
    expect(u.reachable).toBe(false);
    // DNS hiccups / timeouts are "unknown", never "unreachable" (a blank beats a wrong value).
    const t = site.analyzeSite({ pages: [], tried: [{ url: 'https://a.com/', status: 0, error: 'EAI_AGAIN' }, { url: 'https://www.a.com/', status: 0, error: 'TimeoutError' }] });
    expect(t.reachable).toBeNull();
  });

  it('reads size claims (real kiavi.com homepage + public company text)', () => {
    const r = site.analyzeSite({ pages: [{ kind: 'home', url: 'https://www.kiavi.com/', status: 200, html: fx('kiavi-home.html') }] }, { now: NOW });
    expect(r.scale.fundedBillions).toBeGreaterThan(5);
    expect(site.lenderScale('Lima One is backed by MFA Financial, a publicly traded real estate investment trust').publicCompany).toBe(true);
    expect(site.lenderScale('Velocity Financial (NYSE: VEL)').publicCompany).toBe(true);
    expect(site.lenderScale('Over $3 billion funded across 25,000+ deals').fundedBillions).toBe(3);
    expect(site.lenderScale('We fund $250k to $5M loans')).toMatchObject({ fundedBillions: null, publicCompany: false });
  });

  it('search boxes are not contact forms; embedded form providers are', () => {
    const search = '<html><body><form role="search"><input name="s"></form></body></html>';
    expect(site.analyzeSite({ pages: [{ kind: 'home', url: 'https://a.com/', status: 200, html: search }] }).hasForm).toBe(false);
    const jot = '<html><body><iframe src="https://form.jotform.com/123"></iframe></body></html>';
    expect(site.analyzeSite({ pages: [{ kind: 'home', url: 'https://a.com/', status: 200, html: jot }] }).hasForm).toBe(true);
  });

  it('picks contact and apply pages on the same site', () => {
    const subs = site.pickSubPages('<a href="/contact-us">Contact</a><a href="https://apply.acme.com/start">Apply Now</a><a href="https://x.com/contact">x</a>', 'https://www.acme.com/');
    expect(subs.contact).toBe('https://www.acme.com/contact-us');
    expect(subs.apply).toBe('https://apply.acme.com/start');
  });
});

describe('google ads', () => {
  it('parses the Transparency Center SearchCreatives response (kiavi.com)', () => {
    const r = ads.parseSearchCreatives(fx('atc-kiavi-searchcreatives.json'));
    expect(r.creativesOnPage).toBeGreaterThan(10);
    expect(r.advertisers).toContain('Lendinghome');
    expect(r.lastShown).toMatch(/^2026-/);
    expect(ads.parseSearchCreatives('{}')).toEqual({ creativesOnPage: 0, firstShown: null, lastShown: null, advertisers: [], lastShownDays: [] });
  });

  it('reads the visible ads count', () => {
    expect(ads.parseAdsCountText(fx('atc-kiavi-text.txt'))).toMatchObject({ count: 200, approx: true });
    expect(ads.parseAdsCountText(fx('atc-welend-text.txt'))).toMatchObject({ count: 0 });
    expect(ads.parseAdsCountText('foo\n1.2K ads\nbar').count).toBe(1200);
    expect(ads.parseAdsCountText('nothing here')).toBeNull();
  });

  it('combines Transparency Center + tag evidence', () => {
    const rpc = ads.parseSearchCreatives(fx('atc-kiavi-searchcreatives.json'));
    const on = ads.combineAds('kiavi.com', { ok: true, count: { count: 200, approx: true, label: '~200 ads' }, rpc }, { googleAds: 'AW-972397941' }, { now: new Date(rpc.lastShown) });
    expect(on.running).toBe(true);
    expect(on.evidence).toMatch(/~200 ads/);
    expect(on.url).toBe('https://adstransparency.google.com/?region=US&domain=kiavi.com');

    const old = ads.combineAds('x.com', { ok: true, count: { count: 4, label: '4 ads' }, rpc: { lastShown: '2026-05-01', advertisers: [] } }, null, { now: NOW });
    expect(old).toMatchObject({ running: false, recentlyRan: true });

    const none = ads.combineAds('welend.com', { ok: true, count: { count: 0, label: '0 ads' }, rpc: null }, { googleAds: false });
    expect(none).toMatchObject({ running: false, adCount: 0 });

    expect(ads.combineAds('a.com', { ok: false, error: 'captcha' }, { googleAds: 'AW-1234567890' })).toMatchObject({ running: true, basis: 'site_tag' });
    expect(ads.combineAds('a.com', { ok: false, error: 'timeout' }, { googleAds: false }).running).toBeNull();
  });
});

describe('google business profile', () => {
  const places = [
    { name: 'We Lend USA', website: 'https://welendusa.com/', phone: '+13055550100', rating: 5, reviews: 12, mapsUrl: 'https://maps.google.com/?cid=1' },
    { name: 'Kiavi', website: 'https://www.kiavi.com/', phone: '+18444154663', rating: 4.4, reviews: 745, mapsUrl: 'https://maps.google.com/?cid=2' },
    { name: 'Acme Private Lending', website: null, phone: '(813) 555-0100', rating: 4.8, reviews: 35, mapsUrl: 'https://maps.google.com/?cid=3' },
  ];
  it('accepts only name + website or name + phone matches', () => {
    expect(gbp.matchGbp({ company: 'Kiavi', domain: 'kiavi.com' }, places)).toMatchObject({ reviews: 745, match: 'website+name' });
    expect(gbp.matchGbp({ company: 'WeLend', domain: 'welend.com' }, places)).toBeNull(); // similar name, other website
    expect(gbp.matchGbp({ company: 'Acme Private Lending LLC', domain: 'acmepl.com' }, places, ['+18135550100'])).toMatchObject({ reviews: 35, match: 'phone+name' });
    expect(gbp.matchGbp({ company: 'Totally Different Capital', domain: 'acmepl.com' }, places, ['+18135550100'])).toBeNull();
  });
  it('name similarity ignores legal suffixes and generic words', () => {
    expect(gbp.nameSimilarity('Sherman Bridge Lending', 'Sherman Bridge Lending LLC')).toBe(1);
    expect(gbp.nameSimilarity('WeLend', 'We Lend')).toBe(1);
    expect(gbp.nameSimilarity('Lima One Capital', 'RCN Capital')).toBe(0);
  });
});

describe('traffic tier', () => {
  it('parses sitemaps (real kiavi.com sitemap)', () => {
    const sm = traffic.parseSitemap(fx('kiavi-sitemap.xml'));
    expect(sm.entries.length).toBeGreaterThan(50);
    expect(traffic.parseSitemap('<sitemapindex><sitemap><loc>https://a.com/post-sitemap.xml</loc></sitemap></sitemapindex>')).toMatchObject({ isIndex: true });
  });

  it('tiers from Tranco rank and footprint', () => {
    const base = { reachable: true, trancoId: '382KL', rdap: { registered: '2015-01-01' } };
    expect(traffic.trafficTier({ ...base, trancoRank: 272662 }).tier).toBe('high');
    expect(traffic.trafficTier({ ...base, trancoRank: 984371 }).tier).toBe('medium');
    const big = traffic.trafficTier({ ...base, trancoRank: null, wayback: { ok: true, days12m: 39 }, sitemap: { found: true, urls: 450, blogPosts: 120, latestBlogPost: '2026-12-01' } }, { now: NOW });
    expect(big.tier).toBe('medium');
    const small = traffic.trafficTier({ ...base, trancoRank: null, wayback: { ok: true, days12m: 3 }, sitemap: { found: true, urls: 70, blogPosts: 0 } }, { now: NOW });
    expect(small.tier).toBe('low');
    const tiny = traffic.trafficTier({ ...base, trancoRank: null, wayback: { ok: true, days12m: 0 }, sitemap: { found: false } }, { now: NOW });
    expect(tiny.tier).toBe('none');
    expect(tiny.evidence).toMatch(/not in Tranco top 1M/);
    expect(traffic.trafficTier({ reachable: false }).tier).toBe('none');
    expect(traffic.trafficTier({ reachable: true }).tier).toBeNull();
  });

  it('Tranco lookup', () => {
    traffic.setTrancoForTests(new Map([['kiavi.com', 272662]]));
    expect(traffic.trancoRank('kiavi.com')).toBe(272662);
    expect(traffic.trancoRank('welend.com')).toBeNull();
  });
});

describe('collectSignals (offline)', () => {
  it('fills every signal key and records why instead of throwing', async () => {
    const { newLender } = await import('../../src/lender/schema.js');
    const l = newLender({ domain: 'example-offline-lender.com', company: 'Example Lending', notes: ['keep me'] });
    const out = await S.collectSignals(l);
    expect(out).toBe(l);
    expect(out.signals.site.reachable).toBe(false);
    expect(out.signals.googleAds.running).toBeNull();
    expect(out.signals.traffic.tier).toBe('none');
    expect(out.notes[0]).toBe('keep me');
    expect(out.notes.join(' ')).toMatch(/site unreachable/);
    expect(out.stages.signals).toBeTruthy();
  });

  it('no domain -> note, no throw', async () => {
    const out = await S.collectSignals({ company: 'No Site Lending', notes: [], signals: {} });
    expect(out.notes[0]).toMatch(/no domain/);
  });
});
