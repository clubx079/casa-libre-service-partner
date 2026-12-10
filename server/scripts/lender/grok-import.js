// Merge a Grok bot answer into a lender run (manual mode).
//   node scripts/lender/grok-import.js <run name or folder> <answer.json>
// The answer is the JSON Grok returned for grok-job.txt: { runId?, summary, items: [...] } (code fences are ok).
// Re-scores the touched lenders and rewrites leads.csv / leads.json / report.md.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const [runArg, fileArg] = process.argv.slice(2);
const answerPath = fileArg ? path.resolve(fileArg) : null;
process.chdir(serverRoot);

if (!runArg || !answerPath) {
  console.error('Usage: node scripts/lender/grok-import.js <run name or folder> <answer.json>');
  process.exit(1);
}
const { findRunDir } = await import('../../src/lender/export.js');
const { importGrokReport } = await import('../../src/lender/grok.js');
const runDir = findRunDir(runArg);
if (!runDir) { console.error(`Run not found: ${runArg}`); process.exit(1); }
if (!fs.existsSync(answerPath)) { console.error(`File not found: ${answerPath}`); process.exit(1); }
try {
  const r = await importGrokReport(runDir, fs.readFileSync(answerPath, 'utf8'), { log: (m) => console.log(m) });
  console.log(`Merged into ${runDir}: ${r.matched} lenders, ${r.applied} facts applied, ${r.conflicts} conflicts${r.unknown?.length ? `, unknown refs: ${r.unknown.join(', ')}` : ''}`);
  process.exit(0);
} catch (e) {
  console.error(`Import failed: ${e.message}`);
  process.exit(1);
}
