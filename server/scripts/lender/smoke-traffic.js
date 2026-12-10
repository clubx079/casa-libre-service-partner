// Traffic signal smoke run (builder B): Common Crawl web-graph rank + Tranco + Wayback + sitemap on ~10 domains.
// Usage (from server/):
//   node scripts/lender/smoke-traffic.js --build-cc [path-to-domain-ranks.txt.gz]   build the CC rank index once
//   node scripts/lender/smoke-traffic.js [domain ...]                               smoke run (uses the disk cache)
//   node scripts/lender/smoke-traffic.js --calibrate                                CC rank of Tranco-listed domains
import fs from 'node:fs';
import path from 'node:path';
import { newLender } from '../../src/lender/schema.js';
import { collectTraffic, loadTranco } from '../../src/lender/signals/traffic.js';
import { buildRankIndex, ccDomainRank, rankMeta, CC_DIR, CC_RELEASE } from '../../src/lender/signals/commoncrawl.js';
import { CACHE_ROOT } from '../../src/lender/signals/cache.js';

const args = process.argv.slice(2);

if (args[0] === '--build-cc') {
  const local = args[1] || path.join(CC_DIR, `${CC_RELEASE}-domain-ranks.txt.gz`);
  const t0 = Date.now();
  const meta = await buildRankIndex({ source: fs.existsSync(local) ? local : undefined, onProgress: (m) => console.log(`${((Date.now() - t0) / 1000).toFixed(0)}s ${m}`) });
  console.log(JSON.stringify(meta, null, 2));
  process.exit(0);
}

if (args[0] === '--calibrate') {
  // Where do Tranco-ranked domains sit in the CC harmonic-centrality ranking? (median per Tranco band)
  if (!rankMeta()) { console.log('CC index not built'); process.exit(1); }
  const dir = path.join(CACHE_ROOT, 'tranco');
  const file = fs.readdirSync(dir).filter((f) => /^tranco-\w+\.csv$/.test(f)).sort().pop();
  const rows = fs.readFileSync(path.join(dir, file), 'utf8').split('\n').map((l) => l.split(',')).filter((r) => r.length === 2).map(([r, d]) => [Number(r), d.trim()]);
  const bands = [[1, 10_000], [10_001, 100_000], [100_001, 300_000], [300_001, 600_000], [600_001, 900_000], [900_001, 1_000_000]];
  const q = (a, p) => a[Math.min(a.length - 1, Math.floor(p * a.length))];
  for (const [lo, hi] of bands) {
    const sample = rows.filter(([r, d]) => r >= lo && r <= hi && /\.com$/.test(d)).filter((_, i) => i % 50 === 0).slice(0, 400);
    const hc = sample.map(([, d]) => ccDomainRank(d)?.hcRank).filter(Boolean).sort((a, b) => a - b);
    console.log(`Tranco ${lo}-${hi} (.com, n=${sample.length}, in CC ${hc.length}): CC hc rank p10 ${q(hc, 0.1)?.toLocaleString()} p25 ${q(hc, 0.25)?.toLocaleString()} median ${q(hc, 0.5)?.toLocaleString()} p75 ${q(hc, 0.75)?.toLocaleString()} p90 ${q(hc, 0.9)?.toLocaleString()}`);
  }
  process.exit(0);
}

const DEFAULT = ['tuskercap.com', 'archmontcapitallending.com', 'fundedcapital.com', 'westportlending.com', 'apolloniaeq.com', 'versaracapital.com', 'matchpointlending.com', 'kiavi.com', 'limaone.com', 'rcncapital.com'];
const list = args.length ? args : DEFAULT;
await loadTranco().catch(() => null);
const out = [];
for (const domain of list) {
  const lender = newLender({ domain, website: `https://${domain}` });
  const t0 = Date.now();
  const t = await collectTraffic(lender, { siteUrl: `https://${domain}`, reachable: true });
  out.push({ domain, ...t });
  console.log(`${domain.padEnd(28)} tier=${String(t.tier).padEnd(6)} tranco=${t.trancoRank ?? '-'} ccRank=${t.ccRank?.toLocaleString('en-US') ?? '-'} ccPct=${t.ccPercentile ?? '-'} wbDays12m=${t.waybackDays12m ?? '-'} wb3m=${t.waybackDays3m ?? '-'} wbMonths=${t.waybackMonths12m ?? '-'} sitemap=${t.sitemapUrls ?? '-'} ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  console.log(`   ${t.evidence}`);
}
const dest = path.resolve(CACHE_ROOT, '..', '..', 'runs', 'dev-B');
fs.mkdirSync(dest, { recursive: true });
fs.writeFileSync(path.join(dest, 'traffic-smoke.json'), JSON.stringify(out, null, 2));
console.log(`saved ${path.join(dest, 'traffic-smoke.json')}`);
