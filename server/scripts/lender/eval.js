// Score a run against the gold set and (re)write its leads.csv / leads.json / report.md.
//   node scripts/lender/eval.js <run name or folder>
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.chdir(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));
const { findRunDir, loadState, saveState, writeOutputs } = await import('../../src/lender/export.js');
const { evaluateRun, formatEvalMarkdown } = await import('../../src/lender/eval/run.js');

const dir = findRunDir(process.argv[2] || '');
if (!dir) { console.error('Usage: node scripts/lender/eval.js <run name or folder>'); process.exit(1); }
const state = loadState(dir);
console.log(formatEvalMarkdown(evaluateRun(state.lenders || [])));
writeOutputs(dir, state);
saveState(dir, state);
console.log(`\nRewrote ${path.join(dir, 'report.md')}`);
