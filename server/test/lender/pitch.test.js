// Pitch (opener + numbered gaps), live Google Ads grading, and the new site signals (llms.txt, load time).
// The pitch is compared with the sales team's hand-made call sheets (10 rows of master-2026-12-10.csv,
// contact names and phones removed): from the same observed facts we must list the same gaps.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPitch, pitchGaps, pitchGapsText } from '../../src/lender/pitch.js';
import { computeScore } from '../../src/lender/score.js';
import { combineAds, liveAdsLast30, parseSearchCreatives } from '../../src/lender/signals/googleAds.js';
import { analyzeSite, isLlmsTxt } from '../../src/lender/signals/site.js';
import { dialerFields, CSV_COLUMNS, toLenderCsv } from '../../src/lender/export.js';
import { explainLead } from '../../src/lender/explain.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'lender');
const read = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
const NOW = new Date('2026-12-11T12:00:00Z');

function parseCsv(text) {
  const rows = []; let row = []; let cell = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; continue; }
    if (c === '"') q = true; else if (c === ',') { row.push(cell); cell = ''; } else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows.filter((r) => r.length > 1);
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h.replace(/^﻿/, ''), r[i] ?? ''])));
}

const PLATFORM = { 'GoDaddy builder': ['godaddy', true], Wix: ['wix', true], Squarespace: ['squarespace', true], Duda: ['duda', true], WordPress: ['wordpress', false], Webflow: ['webflow', false] };

/** One call-sheet row -> the lender record our engine would hold for the same observed facts. */
function lenderFromSheet(r) {
  const [platform, builder] = PLATFORM[r.website_platform] || ['custom', false];
  const form = r.has_online_form;
  const ads = r.google_ads_status;
  const live = Number(r.google_ads_live_30d);
  const reviews = (r.google_reviews.match(/^(\d+) Google reviews/) || [])[1];
  const chat = r.chat_widget && r.chat_widget !== 'none' ? [r.chat_widget.toLowerCase()] : [];
  return {
    company: r.company,
    signals: {
      site: {
        reachable: true, https: r.website_https === 'yes', mobileViewport: r.website_mobile_ready !== 'no', platform, builder,
        copyrightYear: /^\d{4}$/.test(r.website_copyright) ? Number(r.website_copyright) : null,
        hasApply: form === 'yes' ? true : form === 'no' ? false : null, hasForm: form === 'unknown' ? null : true,
        loadSeconds: r.website_load_seconds ? Number(r.website_load_seconds) : null, llmsTxt: r.llms_txt === 'yes', issues: [],
      },
      tags: { googleAds: false, ga4: /Google Analytics/.test(r.tracking_tools) ? 'G-TEST1234' : false, gtm: false, other: chat, ids: { ua: [] } },
      googleAds: /^Running/.test(ads) ? { running: true, basis: 'transparency_center', liveAds30d: live, adCount: live }
        : /^Ran Google Ads before/.test(ads) ? { running: false, recentlyRan: true, basis: 'transparency_center' }
          : { running: false, recentlyRan: false, basis: 'transparency_center' },
      gbp: reviews ? { reviews: Number(reviews) } : null,
      traffic: { sitemapUrls: r.website_pages ? Number(r.website_pages) : null },
    },
  };
}

const SHEET_KEY = [
  [/^No online loan application/, 'application'], [/^(No Google Ads|Ran Google Ads|Already paying for Google Ads)/, 'ads'],
  [/^Only \d+ Google reviews/, 'reviews'], [/^Dated website/, 'dated'], [/^Thin content/, 'thin'],
  [/^Not set up for ChatGPT/, 'llms'], [/^No chat/, 'chat'], [/^No analytics/, 'analytics'],
];
const sheetKeys = (text) => text.split(' | ').map((g) => g.replace(/^\d+\.\s*/, '')).filter(Boolean)
  .map((g) => (SHEET_KEY.find(([re]) => re.test(g)) || [null, `?${g.slice(0, 30)}`])[1]);

describe('pitch: same gaps as the sales team\'s call sheets', () => {
  const rows = parseCsv(read('pitch/hamza-sample.csv'));
  it('fixture has the sample rows', () => expect(rows.length).toBe(10));
  for (const r of rows) {
    it(r.company, () => {
      const ours = pitchGaps(lenderFromSheet(r), { now: NOW }).map((g) => g.key);
      expect(ours).toEqual(sheetKeys(r.pitch_gaps));
    });
  }
  it('dated-website reasons and Ads wording follow the sheets', () => {
    const mm = rows.find((r) => /^M&M/.test(r.company));
    const g = pitchGaps(lenderFromSheet(mm), { now: NOW });
    expect(g.find((x) => x.key === 'dated').fact).toBe('dated website (© 2011, GoDaddy builder template)');
    expect(g.find((x) => x.key === 'ads').fact).toBe('no Google Ads');
    const minnow = rows.find((r) => /^Minnow/.test(r.company));
    expect(pitchGaps(lenderFromSheet(minnow), { now: NOW })[0].fact).toBe('already paying for Google Ads (6 ads in the last 30 days)');
  });
});

describe('pitch: only observed facts', () => {
  const observed = () => ({
    company: 'Prime Funding Group', domain: 'pfginvestment.com',
    decisionMaker: { name: 'Dave Jones', firstName: 'Dave' },
    signals: {
      site: { reachable: true, https: true, mobileViewport: true, platform: 'wordpress', builder: false, copyrightYear: 2026, hasApply: false, hasForm: true, loadSeconds: 1.4, llmsTxt: false, llmsTxtUrl: 'https://pfginvestment.com/llms.txt', issues: [], url: 'https://pfginvestment.com/' },
      tags: { googleAds: false, ga4: 'G-ABCDEF1234', gtm: false, other: [], ids: { ua: [] }, url: 'https://pfginvestment.com/' },
      googleAds: { running: false, recentlyRan: false, basis: 'transparency_center', url: 'https://adstransparency.google.com/?region=US&domain=pfginvestment.com' },
      gbp: null, gbpChecked: true,
      traffic: { sitemapUrls: 12 },
    },
  });

  it('opener: first name, company, the first three gaps', () => {
    const p = buildPitch(observed(), { now: NOW });
    expect(p.opener).toBe("Dave, I looked at Prime Funding Group's online presence and saw: no online loan application (contact form/phone only); no Google Ads; thin content (12 pages).");
    expect(pitchGapsText(p)).toBe([
      '1. No online loan application (contact form/phone only): our multi-step loan form captures every request, including partial ones',
      '2. No Google Ads: we run DSCR and fix & flip campaigns from $50/day with weekly reports',
      '3. Thin content (12 pages): a page for every loan program, all 50 states and key cities, plus guides',
      "4. Not set up for ChatGPT and other AI assistants (no llms.txt): an llms.txt and AI-ready pages; our first client's inquiries came mostly from ChatGPT and Google search",
      '5. No chat or instant reply on the site: our AI texting agent answers new leads within seconds, day or night',
    ].join(' | '));
    // No Google profile found is not a review count: no "few reviews" claim. Fresh WordPress site: not "dated".
    expect(p.gaps.map((g) => g.key)).not.toContain('reviews');
    expect(p.gaps.map((g) => g.key)).not.toContain('dated');
  });

  it('nothing checked -> nothing claimed', () => {
    const p = buildPitch({ company: 'Unknown Co', signals: { site: { reachable: null }, googleAds: { running: null }, tags: null } });
    expect(p).toEqual({ opener: null, gaps: [] });
    // Tags not read: no "no chat", "no analytics" or "no Ads tag" claims; llms.txt not checked: no claim.
    const q = observed(); q.signals.tags = null; q.signals.site.llmsTxt = null; q.signals.googleAds = { running: null };
    expect(pitchGaps(q, { now: NOW }).map((g) => g.key)).toEqual(['application', 'thin']);
  });

  it('few reviews only from a real Google count; chat widgets and WhatsApp stop the "no chat" claim', () => {
    const l = observed();
    l.signals.gbp = { reviews: 7, url: 'https://maps.google.com/?cid=1' };
    l.signals.tags.other = ['tidio'];
    const keys = pitchGaps(l, { now: NOW }).map((g) => g.key);
    expect(keys).toContain('reviews');
    expect(pitchGaps(l, { now: NOW }).find((g) => g.key === 'reviews').fact).toBe('only 7 Google reviews');
    expect(keys).not.toContain('chat');
    const w = observed(); w.contacts = { business: { whatsapp: ['+13055550100'] } };
    expect(pitchGaps(w, { now: NOW }).map((g) => g.key)).not.toContain('chat');
  });

  it('no decision maker: opener without a name', () => {
    const l = observed(); delete l.decisionMaker;
    expect(buildPitch(l, { now: NOW }).opener).toMatch(/^I looked at Prime Funding Group's online presence/);
  });

  it('export: pitch_opener / pitch_gaps columns and dialer fields', () => {
    const l = { ...observed(), id: 'pfginvestment.com', score: { grade: 'A', points: 60 } };
    l.pitch = buildPitch(l, { now: NOW });
    const d = dialerFields(l);
    expect(d.pitchOpener).toMatch(/^Dave, I looked at/);
    expect(d.pitchGaps).toMatch(/^1\. No online loan application/);
    const heads = CSV_COLUMNS.map(([h]) => h);
    expect(heads).toEqual(expect.arrayContaining(['pitch_opener', 'pitch_gaps', 'llms.txt', 'Homepage Load Seconds', 'Sitemap Last Updated', 'Live Google Ads 30d']));
    const csv = toLenderCsv([l]);
    expect(csv.split('\r\n')[1]).toContain('Dave, I looked at Prime Funding Group');
  });

  it('research trail explains the pitch, llms.txt and load time for older records', () => {
    const l = observed(); l.pitch = buildPitch(l, { now: NOW }); l.score = { grade: 'B', points: 30, reasons: [] };
    l.signals.site.loadSeconds = 1.4;
    const rows = explainLead(l);
    expect(rows.find((r) => r.field === 'grade').steps.map((s) => s.layer)).toContain('Pitch (opener + what to pitch)');
    const mk = rows.find((r) => r.field === 'marketing').steps.map((s) => s.layer);
    expect(mk).toEqual(expect.arrayContaining(['/llms.txt file (for AI assistants)', 'Homepage download time', 'Sitemap']));
  });
});

describe('live Google Ads (last 30 days) and grading', () => {
  it('counts ads shown in the last 30 days from the Transparency Center page', () => {
    const rpc = parseSearchCreatives(read('signals/atc-kiavi-searchcreatives.json'));
    expect(rpc.lastShownDays.length).toBe(rpc.creativesOnPage);
    const now = new Date(rpc.lastShown);
    const live = liveAdsLast30({ rpc }, { now, total: 200 });
    expect(live.count).toBeGreaterThan(0);
    const ads = combineAds('kiavi.com', { ok: true, count: { count: 200, approx: true, label: '~200 ads' }, rpc }, null, { now });
    expect(ads.liveAds30d).toBe(live.count);
    expect(ads.evidence).toMatch(/shown in the last 30 days/);
    // Old ads only: 0 live.
    const old = combineAds('x.com', { ok: true, count: { count: 4, label: '4 ads' }, rpc: { lastShown: '2026-05-01', lastShownDays: ['2026-05-01', '2026-04-01'], advertisers: [] } }, null, { now: NOW });
    expect(old).toMatchObject({ running: false, recentlyRan: true, liveAds30d: 0 });
    // Every listed ad is live and the total is bigger: a lower bound.
    expect(liveAdsLast30({ rpc: { lastShownDays: ['2026-12-10', '2026-12-09'] } }, { now: NOW, total: 50 })).toEqual({ count: 2, atLeast: true });
    expect(liveAdsLast30({ rpc: null }, { now: NOW, total: 3 })).toBeNull();
  });

  const lender = (googleAds) => ({
    type: 'direct_lender', typeEvidence: { confidence: 0.9 }, activity: { loans: 12, period: '2025' },
    signals: { googleAds, site: { reachable: true, https: true, hasPhone: true, hasForm: false, builder: true, platform: 'wix', mobileViewport: true }, traffic: { tier: 'low' }, gbp: { reviews: 3 } },
  });

  it('10+ live ads in the last 30 days -> C (already markets heavily)', () => {
    const r = computeScore(lender({ running: true, basis: 'transparency_center', adCount: 14, liveAds30d: 12 }));
    expect(r.grade).toBe('C');
    expect(r.caps.join(' ')).toMatch(/already markets heavily: 12 live Google ads in the last 30 days/);
  });

  it('any live ads -> at most B; fewer than 10 is not capped', () => {
    const r = computeScore(lender({ running: true, basis: 'transparency_center', adCount: 3, liveAds30d: 3 }));
    expect(r.caps).toEqual([]);
    expect(r.grade).toBe('B');
    expect(r.notA).toContain('runs Google Ads');
    expect(r.reasons.join(' ')).toMatch(/3 live in the last 30 days/);
    const off = computeScore(lender({ running: false, recentlyRan: false, basis: 'transparency_center', adCount: 0, liveAds30d: 0 }));
    expect(off.reasons.join(' ')).toMatch(/not running Google Ads/);
  });
});

describe('site signals: llms.txt and load time', () => {
  it('llms.txt must be a text file, not a page', () => {
    expect(isLlmsTxt({ status: 200, contentType: 'text/plain', body: '# Acme Lending\n> Hard money loans in Texas\n- [Loans](https://acme.com/loans)' })).toBe(true);
    expect(isLlmsTxt({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body>Not found</body></html>' })).toBe(false);
    expect(isLlmsTxt({ status: 200, contentType: '', body: '<html><head></head><body>Page not found</body></html>' })).toBe(false);
    expect(isLlmsTxt({ status: 404, body: '' })).toBe(false);
  });
  it('homepage download time and slow flag', () => {
    const html = `<html><head><meta name="viewport" content="width=device-width"></head><body>${'Acme Lending funds fix and flip loans. '.repeat(30)} Call (512) 555-0150</body></html>`;
    const r = analyzeSite({ pages: [{ kind: 'home', url: 'https://acme.com/', status: 200, html, loadMs: 3540 }] }, { now: NOW });
    expect(r.loadSeconds).toBe(3.5);
    expect(r.issues.join(' ')).toMatch(/slow homepage \(3\.5s/);
    expect(r.phones[0]).toMatchObject({ e164: '+15125550150', type: 'unknown' });
    expect(analyzeSite({ pages: [{ kind: 'home', url: 'https://acme.com/', status: 200, html }] }).loadSeconds).toBeNull();
  });
});
