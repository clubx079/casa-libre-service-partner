import { describe, it, expect, vi, afterAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Keep test caches apart from real runs (server/cache is git-ignored).
process.env.LENDER_CACHE_DIR = path.join(HERE, '..', '..', 'cache', `test-qualify-${process.pid}`);

// Never call the real Claude API from tests.
const httpJson = vi.fn();
vi.mock('../../src/http.js', async (orig) => ({ ...(await orig()), httpJson: (...a) => httpJson(...a) }));
vi.mock('../../src/browser.js', () => ({ renderPage: vi.fn(async () => null), closeBrowser: async () => {} }));

const { classifyTexts, qualifyLender, pickLoanPages, llmUsage, buildLlmPrompt } = await import('../../src/lender/qualify.js');
const { newLender } = await import('../../src/lender/schema.js');
const { config } = await import('../../src/config.js');
const { pageText } = await import('../../src/extract.js');
const cheerio = await import('cheerio');

const SITES = path.join(HERE, '..', 'fixtures', 'lender', 'discovery', 'sites');
const site = (f) => fs.readFileSync(path.join(SITES, f), 'utf8');
const pagesOf = (...files) => files.map((f) => ({ url: `https://example.test/${f}`, label: f, text: pageText(site(f)) }));

beforeEach(() => { httpJson.mockReset(); llmUsage.calls = 0; });

describe('classifyTexts (keyword rules)', () => {
  it('direct lender: lends own capital', () => {
    const r = classifyTexts([{ url: 'u', text: 'Acme Capital is a direct private lender for real estate investors. We lend our own capital with in-house underwriting. Fix and flip loans, bridge loans, DSCR rental loans and ground-up construction. Funded over $250 million in loans. Brokers welcome. Apply now for a term sheet. Loans to 75% LTV of ARV for investment properties.' }]);
    expect(r.type).toBe('direct_lender');
    expect(r.confidence).toBeGreaterThanOrEqual(0.8);
    expect(r.products).toEqual(expect.arrayContaining(['fix_flip', 'bridge', 'dscr', 'construction']));
    expect(r.unsure).toBe(false);
  });
  it('broker: network of lenders', () => {
    const r = classifyTexts([{ url: 'u', text: 'We are a commercial mortgage brokerage. Our network of over 300 lenders lets us shop your loan and match you with the right lender. We broker bridge loans, DSCR loans and fix and flip financing for real estate investors. Compare offers from multiple lenders with one application.' }]);
    expect(r.type).toBe('broker');
    expect(r.confidence).toBeGreaterThanOrEqual(0.7);
  });
  it('bank and credit union', () => {
    expect(classifyTexts([{ url: 'u', text: 'Open an account today. Checking accounts, savings accounts, online banking and mobile banking. Home loans and business loans. Member FDIC. Equal Housing Lender. ' + 'x'.repeat(300) }]).type).toBe('bank');
    expect(classifyTexts([{ url: 'u', text: 'Join our credit union. Membership eligibility: live or work in the county. Federally insured by NCUA. Auto loans, mortgages, share certificates. ' + 'x'.repeat(300) }]).type).toBe('credit_union');
    expect(classifyTexts([{ url: 'u', text: 'y'.repeat(400) }], { company: 'First County Bank' }).type).toBe('bank');
  });
  it('retail home-mortgage company is not a private lender', () => {
    const r = classifyTexts([{ url: 'u', text: 'Mortgage rates today. FHA loans, VA loans, USDA loans, jumbo loans and conventional loans for first-time home buyers. Get pre-approved and refinance your home. Our loan officers make the mortgage process easy. Mortgage lending since 1999. ' }]);
    expect(r.type).toBe('not_lender');
    expect(r.reasons[0]).toMatch(/retail home-mortgage/);
  });
  it('not a lender: real estate agency', () => {
    const r = classifyTexts([{ url: 'u', text: 'Search homes for sale in Miami. Our realtors and real estate agents help you buy and sell. List your home with us. MLS listings updated daily. We also know local mortgage brokers. Contact our team. '.repeat(3) }]);
    expect(r.type).toBe('not_lender');
  });
  it('"Mortgage Brokers" as an audience is a broker program, not a broker', () => {
    const lender = classifyTexts([{ url: 'u', text: 'Loan Programs Mortgage Brokers Contact. We are a direct private lender for real estate investors: fix and flip, bridge and DSCR rental loans. Mortgage brokers are protected. Hundreds of mortgage brokers, loan officers and real estate agents send us deals. '.repeat(2) }]);
    expect(lender.type).toBe('direct_lender');
    const broker = classifyTexts([{ url: 'u', text: 'We are a licensed mortgage broker. We arrange fix and flip, bridge and DSCR loans for real estate investors and investment property owners. '.repeat(3) }]);
    expect(broker.type).toBe('broker');
  });
  it('mixed wording is unsure (goes to Claude)', () => {
    const r = classifyTexts([{ url: 'u', text: 'Acme Funding provides fix and flip loans and DSCR loans to real estate investors. Fast closings, simple process, loans up to 90% LTC. Apply online. Our team has decades of lending experience. Contact us to discuss your next investment property loan. '.repeat(2) }]);
    expect(r.unsure).toBe(true);
  });
});

describe('real site fixtures', () => {
  const cases = JSON.parse(fs.readFileSync(path.join(SITES, 'cases.json'), 'utf8'));
  for (const c of cases) {
    it(`${c.company} -> ${c.expect}`, () => {
      const r = classifyTexts(pagesOf(...c.files), { company: c.company });
      if (c.rulesMaySayUnsure && r.unsure) return; // rules defer to Claude for this one
      expect(r.type).toBe(c.expect);
    });
  }
});

describe('pickLoanPages', () => {
  it('prefers loan program and about pages on the same host', () => {
    const $ = cheerio.load(`<a href="/loan-programs/fix-and-flip">Fix &amp; Flip</a><a href="/about-us">About</a><a href="/apply">Apply</a>
      <a href="https://other.com/loans">x</a><a href="/privacy-policy">Privacy</a><a href="/blog/post-1">Blog</a><a href="/contact">Contact</a>`);
    expect(pickLoanPages($, 'https://www.acme.com/', 3)).toEqual(['https://www.acme.com/loan-programs/fix-and-flip', 'https://www.acme.com/about-us']);
  });
});

describe('qualifyLender', () => {
  const html = (body) => `<html><head><title>t</title></head><body>${body}</body></html>`;
  const fetcherFor = (map) => ({ get: async (u) => (map[u] ? { url: u, html: map[u] } : null), stats: {} });

  it('classifies from the site with rules, no Claude call when sure', async () => {
    const fetcher = fetcherFor({
      'https://acme.test/': html('<h1>Acme Capital</h1><p>Acme Capital is a direct private lender. We lend our own capital to real estate investors with in-house underwriting.</p><a href="/loan-programs">Loan programs</a>'),
      'https://acme.test/loan-programs': html('<p>Fix and flip loans, bridge loans and DSCR rental loans up to 75% LTV. Funded over $100 million in loans. Apply now. Brokers welcome.</p>'),
    });
    const l = newLender({ company: 'Acme Capital', website: 'https://acme.test/' });
    await qualifyLender(l, { fetcher, render: false });
    expect(l.type).toBe('direct_lender');
    expect(l.typeEvidence.method).toBe('rules');
    expect(l.products).toEqual(expect.arrayContaining(['fix_flip', 'bridge', 'dscr']));
    expect(l.blocked).toBeNull();
    expect(l.stages.qualify).toBeTruthy();
    expect(httpJson).not.toHaveBeenCalled();
  });

  it('asks Claude Haiku when the rules are unsure, and caches by domain', async () => {
    const prev = config.anthropicKey;
    config.anthropicKey = 'test-key';
    httpJson.mockResolvedValue({
      stop_reason: 'end_turn',
      usage: { input_tokens: 1500, output_tokens: 80 },
      content: [{ type: 'text', text: '{"type":"broker","products":["dscr","fix_flip"],"confidence":0.8,"reasons":["arranges loans through partner lenders"]}' }],
    });
    const page = html('<p>Unsure Funding helps real estate investors with fix and flip loans and DSCR loans. Fast closings, loans to 90% LTC. Apply online. Decades of lending experience. Call us about your investment property loan.</p>'.repeat(2));
    const fetcher = fetcherFor({ 'https://unsure.test/': page });
    try {
      const l = newLender({ company: 'Unsure Funding', website: 'https://unsure.test/' });
      await qualifyLender(l, { fetcher, render: false });
      expect(httpJson).toHaveBeenCalledTimes(1);
      const [url, req] = httpJson.mock.calls[0];
      expect(url).toBe('https://api.anthropic.com/v1/messages');
      expect(req.body.model).toBe('claude-haiku-5-5');
      expect(req.body.max_tokens).toBeLessThanOrEqual(600);
      expect(req.body.output_config.format.type).toBe('json_schema');
      expect(l.type).toBe('broker');
      expect(l.typeEvidence.method).toBe('claude');
      expect(l.typeEvidence.reasons[0]).toMatch(/^claude:/);
      expect(llmUsage.calls).toBe(1);
      // Same domain again: answered from cache.
      const l2 = newLender({ company: 'Unsure Funding', website: 'https://unsure.test/' });
      await qualifyLender(l2, { fetcher, render: false });
      expect(httpJson).toHaveBeenCalledTimes(1);
      expect(l2.type).toBe('broker');
    } finally {
      config.anthropicKey = prev;
    }
  });

  it('blocks banks and keeps existing data', async () => {
    const fetcher = fetcherFor({ 'https://bank.test/': html('<p>Personal checking accounts, savings accounts, online banking, mortgages and business loans. Member FDIC.</p>'.repeat(3)) });
    const l = newLender({ company: 'Hometown Savings', website: 'https://bank.test/', discoveredFrom: [{ source: 'x', url: 'y' }], products: ['bridge'] });
    await qualifyLender(l, { fetcher, render: false, llm: false });
    expect(l.type).toBe('bank');
    expect(l.blocked).toBe('bank');
    expect(l.discoveredFrom).toHaveLength(1);
    expect(l.products).toContain('bridge');
  });

  it('without a website falls back to directory text with low confidence', async () => {
    const l = newLender({ company: 'Gamma Lending' });
    l.discovery = { descriptions: ['Gamma Lending is a direct private lender providing bridge and fix-and-flip loans. We lend our own capital. Family-run lender in Florida for real estate investors, loans to 65% LTV, closing in 7 days with in-house underwriting and servicing.'], sourceProfiles: ['https://dir.test/gamma'] };
    await qualifyLender(l, { fetcher: fetcherFor({}), render: false });
    expect(l.type).toBe('direct_lender');
    expect(l.typeEvidence.confidence).toBeLessThanOrEqual(0.5);
    expect(l.notes.join(' ')).toMatch(/no website/);
    expect(httpJson).not.toHaveBeenCalled();
  });

  it('prompt is short and capped', () => {
    const p = buildLlmPrompt('X', 'https://x.test', [{ url: 'u', label: 'home', text: 'a'.repeat(50000) }]);
    expect(p.length).toBeLessThan(8000);
  });
});

afterAll(() => {
  const dir = process.env.LENDER_CACHE_DIR;
  if (/[\\/]cache[\\/]test-qualify-\d+$/.test(dir)) fs.rmSync(dir, { recursive: true, force: true });
});
