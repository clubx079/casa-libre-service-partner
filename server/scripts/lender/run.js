// Lender lead engine CLI.
//   node scripts/lender/run.js --name friday --states FL,TX --limit 60
//   node scripts/lender/run.js --name friday --from signals          (re-run signals and everything after)
//   node scripts/lender/run.js --name gold --only-gold [--limit 5]   (stages 2+ on the gold set, for evaluation)
// Options: --counties "Miami-Dade,Broward"  --stages qualify,signals  --concurrency 3  --budget-min 120
//          --grok auto|manual|off  --batch-size 25  --no-llm  --no-skip-capped  --run-dir <folder>
// Output: runs/<YYYY-MM-DD>-<name>/{state.json, leads.csv, leads.json, report.md, grok-job.*}
// Ctrl+C stops after the lenders in flight; run the same command again to resume.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
process.chdir(serverRoot); // config.js loads server/.env from the working folder

// Ids + domains of every lender in the given runs (for --exclude-runs friday,gold-eval).
async function excludeIdsFrom(runs) {
  const ids = new Set();
  if (!runs.length) return ids;
  const { findRunDir, loadState } = await import('../../src/lender/export.js');
  for (const r of runs) {
    const dir = findRunDir(r);
    if (!dir) { console.error(`--exclude-runs: run not found: ${r}`); process.exit(1); }
    for (const l of loadState(dir)?.lenders || []) { ids.add(l.id); if (l.domain) ids.add(l.domain); }
  }
  return ids;
}

export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const [k, inline] = a.slice(2).split('=');
    const key = k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (inline !== undefined) out[key] = inline;
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) out[key] = argv[++i];
    else out[key] = true;
  }
  return out;
}

const list = (v) => (v && v !== true ? String(v).split(',').map((s) => s.trim()).filter(Boolean) : []);

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.name) {
    console.log('Usage: node scripts/lender/run.js --name <run> --states FL,TX [--limit 60] [--from <stage>] [--only-gold] [--grok auto|manual|off]');
    process.exit(args.help ? 0 : 1);
  }
  const { runLenderPipeline, PIPELINE_STAGES } = await import('../../src/lender/pipeline.js');
  const { goldSeeds } = await import('../../src/lender/eval/run.js');
  const states = list(args.states).map((s) => s.toUpperCase());
  if (!args.onlyGold && !states.length && !args.from) { console.error('Give --states (e.g. FL,TX) or --only-gold'); process.exit(1); }
  const stages = list(args.stages);
  for (const s of [...stages, ...(args.from ? [args.from] : [])]) if (!PIPELINE_STAGES.includes(s)) { console.error(`Unknown stage ${s}. Stages: ${PIPELINE_STAGES.join(', ')}`); process.exit(1); }

  const controller = new AbortController();
  let stops = 0;
  process.on('SIGINT', () => {
    stops += 1;
    if (stops > 1) process.exit(130);
    console.log('\nStopping after the lenders in flight (Ctrl+C again to quit now)...');
    controller.abort();
  });

  const llm = args.llm !== 'false' && !args.noLlm;
  if (!llm) process.env.LENDER_LLM = 'false';
  const t0 = Date.now();
  const log = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
  const state = await runLenderPipeline({
    name: args.name,
    runDir: args.runDir ? path.resolve(args.runDir) : undefined,
    states, counties: list(args.counties), limit: Number(args.limit) || 60,
    excludeIds: await excludeIdsFrom(list(args.excludeRuns)),
    from: args.from || null,
    stages: stages.length ? stages : null,
    seedLenders: args.onlyGold ? goldSeeds().slice(0, args.limit ? Number(args.limit) : undefined) : null,
    concurrency: args.concurrency ? Number(args.concurrency) : undefined,
    timeBudgetMs: args.budgetMin ? Number(args.budgetMin) * 60000 : null,
    skipCapped: !args.noSkipCapped,
    stageOpts: llm ? {} : { qualify: { llm: false }, score: { llm: false }, rescore: { llm: false }, people: { llm: false } },
    grok: { mode: args.grok || 'auto', batchSize: args.batchSize ? Number(args.batchSize) : undefined },
    signal: controller.signal,
    log,
  });

  const kept = state.lenders.filter((l) => !l.blocked);
  const g = (x) => kept.filter((l) => l.score?.grade === x).length;
  console.log('');
  console.log(`Run ${state.status}${state.stopReason ? ` (${state.stopReason})` : ''} in ${Math.round((Date.now() - t0) / 1000)}s`);
  console.log(`Lenders: ${state.lenders.length} found, ${kept.length} kept (A ${g('A')}, B ${g('B')}, C ${g('C')}), ${state.lenders.length - kept.length} blocked`);
  if (state.eval?.summary) {
    const s = state.eval.summary;
    const p = (x) => (x == null ? '-' : `${Math.round(x * 100)}%`);
    console.log(`Gold eval: decision maker precision ${p(s.decisionMakerLoose?.precision)} coverage ${p(s.decisionMakerLoose?.coverage)}; big lenders blocked ${p(s.blockedBig?.precision)}`);
  }
  const waiting = (state.grok?.batches || []).filter((b) => b.status === 'waiting_manual');
  if (waiting.length) console.log(`Grok: ${waiting.length} batch(es) waiting — paste ${path.join(state.runDir, 'grok-job.txt')} into Grok, then: node scripts/lender/grok-import.js ${path.basename(state.runDir)} <answer.json>`);
  console.log(`Files: ${state.runDir}`);

  try { (await import('../../src/searchHelper.js')).stopSearchHelper(); } catch { /* not started */ }
  try { await (await import('../../src/browser.js')).closeBrowser(); } catch { /* not started */ }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().then(() => process.exit(0), (e) => { console.error(e?.stack || e); process.exit(1); });
