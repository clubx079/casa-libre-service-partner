// Live smoke run for builder A: discover + qualify a few lenders, write runs/dev-A/lenders.json.
// Usage: node scripts/lender/smoke-discovery.js [--states FL,TX] [--limit 60] [--no-qualify] [--no-llm]
//        [--sources sfranalytics,privatelenderlink,...] [--counties Miami-Dade] [--include-blocked]
//        [--max-llm 150] [--from runs/dev-A/lenders.discovered.json]  (qualify an earlier discovery output)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverLenders } from '../../src/lender/sources/index.js';
import { qualifyLender, llmUsage } from '../../src/lender/qualify.js';
import { stopSearchHelper } from '../../src/searchHelper.js';
import { closeBrowser } from '../../src/browser.js';

const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const flag = (name) => process.argv.includes(`--${name}`);

const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'runs', 'dev-A');
fs.mkdirSync(outDir, { recursive: true });
const logFile = fs.createWriteStream(path.join(outDir, 'smoke.log'), { flags: 'a' });
const log = (m) => { const line = `[${new Date().toISOString().slice(11, 19)}] ${m}`; console.log(line); logFile.write(line + '\n'); };

const states = arg('states', 'FL,TX').split(',');
const limit = Number(arg('limit', 60));
const sources = arg('sources', null)?.split(',');
const stats = {};
try {
  let lenders;
  if (arg('from')) {
    // Re-qualify an earlier discovery output instead of discovering again.
    lenders = JSON.parse(fs.readFileSync(arg('from'), 'utf8'));
    log(`smoke: loaded ${lenders.length} lenders from ${arg('from')}`);
  } else {
    log(`smoke: discover states=${states} limit=${limit}`);
    lenders = await discoverLenders({
      states, counties: arg('counties', '') ? arg('counties').split(',') : [], limit, log, stats,
      includeBlocked: flag('include-blocked'), ...(sources ? { sources } : {}),
    });
  }
  if (!flag('no-qualify')) {
    let i = 0;
    for (const l of lenders) {
      i++;
      await qualifyLender(l, { llm: !flag('no-llm'), log, maxLlmCalls: Number(arg('max-llm', 150)) });
      log(`qualify ${i}/${lenders.length}: ${l.company} [${l.domain || 'no site'}] → ${l.type} ${l.typeEvidence.confidence} (${l.typeEvidence.method || ''})${l.blocked ? ' BLOCKED ' + l.blocked : ''}`);
    }
  }
  fs.writeFileSync(path.join(outDir, 'lenders.json'), JSON.stringify(lenders, null, 2));
  const count = (f) => lenders.reduce((m, l) => { const k = f(l); m[k] = (m[k] || 0) + 1; return m; }, {});
  const summary = { stats, types: count((l) => l.type), blocked: count((l) => l.blocked || 'none'), withWebsite: lenders.filter((l) => l.website).length, withActivity: lenders.filter((l) => l.activity).length, llm: llmUsage };
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
  log(`smoke: done ${JSON.stringify(summary)}`);
} finally {
  stopSearchHelper();
  await closeBrowser();
  logFile.end();
}
process.exit(0);
