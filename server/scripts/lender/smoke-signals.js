// Smoke run for builder B (signals + score) on real lender domains.
// Usage (from server/): node scripts/lender/smoke-signals.js [domain ...]
// Output: runs/dev-B/signals.json (+ prints a table). Uses the on-disk cache.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pLimit from 'p-limit';
import { newLender } from '../../src/lender/schema.js';
import { collectSignals } from '../../src/lender/signals/index.js';
import { scoreLender, llmUsage } from '../../src/lender/score.js';
import { closeBrowser } from '../../src/browser.js';

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'runs', 'dev-B');

// [domain, company, city, state, group]
const SET = [
  ['welend.com', 'WeLend', null, null, 'small'],
  ['gtprivatelending.com', 'GT Private Lending', null, null, 'small'],
  ['shermanbridge.com', 'Sherman Bridge Lending', null, 'CA', 'small'],
  ['bridgewellcapital.com', 'Bridgewell Capital', 'Los Angeles', 'CA', 'small'],
  ['hardmoneybankers.com', 'Hard Money Bankers', null, null, 'small'],
  ['expresscapitalfinancing.com', 'Express Capital Financing', null, null, 'small'],
  ['pacificprivatemoney.com', 'Pacific Private Money', 'Novato', 'CA', 'small'],
  ['rehabfinancial.com', 'Rehab Financial Group', null, null, 'small'],
  ['parkplacefinance.com', 'Park Place Finance', null, null, 'small'],
  ['centerstreetlending.com', 'Center Street Lending', 'Irvine', 'CA', 'small'],
  ['ignitefunding.com', 'Ignite Funding', 'Las Vegas', 'NV', 'small'],
  ['strattonequities.com', 'Stratton Equities', null, 'NY', 'small'],
  ['visiolending.com', 'Visio Lending', 'Austin', 'TX', 'small'],
  ['easystreetcap.com', 'Easy Street Capital', 'Austin', 'TX', 'small'],
  ['kennedyfunding.com', 'Kennedy Funding', 'Englewood Cliffs', 'NJ', 'small'],
  ['raincitycapital.com', 'Rain City Capital', 'Seattle', 'WA', 'small'],
  ['lendity.com', 'Lendity', null, null, 'small'],
  ['hardmoneyman.com', 'Hard Money Man', 'Atlanta', 'GA', 'small'],
  ['fbfunding.com', 'Fidelity Bancorp Funding', null, 'CA', 'small'],
  ['cogocapital.com', 'Cogo Capital', null, null, 'small'],
  ['geltfinancial.com', 'Gelt Financial', null, 'PA', 'small'],
  ['lendsimpli.com', 'LendSimpli', null, null, 'small'],
  ['insulacapitalgroup.com', 'Insula Capital Group', 'Denver', 'CO', 'small'],
  ['kiavi.com', 'Kiavi', 'San Francisco', 'CA', 'big'],
  ['velocitymortgage.com', 'Velocity Mortgage Capital', 'Westlake Village', 'CA', 'big'],
  ['rcncapital.com', 'RCN Capital', 'South Windsor', 'CT', 'big'],
  ['limaone.com', 'Lima One Capital', 'Greenville', 'SC', 'big'],
  ['anchorloans.com', 'Anchor Loans', 'Westlake Village', 'CA', 'big'],
];

const only = process.argv.slice(2);
const list = only.length ? SET.filter((r) => only.includes(r[0])).concat(only.filter((d) => !SET.some((r) => r[0] === d)).map((d) => [d, null, null, null, 'extra'])) : SET;

const limit = pLimit(3);
const started = Date.now();
const results = await Promise.all(list.map(([domain, company, city, state, group]) => limit(async () => {
  const lender = newLender({ domain, website: `https://${domain}`, company, hq: { city, state }, type: 'direct_lender', typeEvidence: { confidence: 0.7, reasons: ['smoke list'], url: null } });
  const t0 = Date.now();
  await collectSignals(lender, { onLog: () => {} });
  await scoreLender(lender);
  const s = lender.signals;
  console.log(`${domain.padEnd(28)} ${lender.score.grade} ${String(lender.score.points).padStart(4)}  ads=${s.googleAds?.running}${s.googleAds?.adCount != null ? `(${s.googleAds.adCount})` : ''} gbp=${s.gbp ? `${s.gbp.rating}/${s.gbp.reviews}` : '-'} traffic=${s.traffic?.tier} plat=${s.site?.platform} phone=${s.site?.hasPhone} form=${s.site?.hasForm} ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  return { group, lender };
})));

fs.mkdirSync(OUT, { recursive: true });
const summary = results.map(({ group, lender: l }) => ({
  domain: l.domain, group, grade: l.score.grade, points: l.score.points,
  adsRunning: l.signals.googleAds?.running ?? null, adCount: l.signals.googleAds?.adCount ?? null, lastAd: l.signals.googleAds?.lastShown ?? null, adsTag: l.signals.googleAds?.adsTag ?? null,
  gbp: l.signals.gbp ? { name: l.signals.gbp.name, rating: l.signals.gbp.rating, reviews: l.signals.gbp.reviews, match: l.signals.gbp.match } : null,
  traffic: l.signals.traffic?.tier ?? null, trancoRank: l.signals.traffic?.trancoRank ?? null, wayback12m: l.signals.traffic?.waybackDays12m ?? null, sitemapUrls: l.signals.traffic?.sitemapUrls ?? null,
  platform: l.signals.site?.platform ?? null, hasPhone: l.signals.site?.hasPhone ?? null, hasForm: l.signals.site?.hasForm ?? null, hasApply: l.signals.site?.hasApply ?? null,
  issues: l.signals.site?.issues || [], whyFit: l.score.whyFit, whySource: l.score.whySource, reasons: l.score.reasons,
}));
fs.writeFileSync(path.join(OUT, 'signals.json'), JSON.stringify({ ranAt: new Date().toISOString(), seconds: Math.round((Date.now() - started) / 1000), llm: llmUsage(), summary, records: results.map((r) => r.lender) }, null, 2));
console.log('LLM usage', llmUsage());
console.log('wrote', path.join(OUT, 'signals.json'));
await closeBrowser();
process.exit(0);
