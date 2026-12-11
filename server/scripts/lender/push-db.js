#!/usr/bin/env node
// Copy a run's lenders into the Lead Finder DB for one workspace (the app does this by itself after each run;
// use this for runs made from the command line).
//
//   node scripts/lender/push-db.js <run> --workspace <uuid> [--dry]
//
// Without --workspace the rows go to workspace '' (not assigned). Upserts by (workspace, lender id) and never
// sends the sales_* columns, so status and notes survive re-syncs. Credentials come from server/.env.
import path from 'node:path';
import '../../src/config.js';
import { findRunDir, loadState } from '../../src/lender/export.js';
import { leadDb, runToRows } from '../../src/lender/leadDb.js';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const runArg = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--workspace');
const workspaceUuid = flag('--workspace') || '';
const DRY = args.includes('--dry');
if (!runArg) { console.error('usage: node scripts/lender/push-db.js <run> --workspace <uuid> [--dry]'); process.exit(1); }

try {
  const runDir = findRunDir(runArg);
  const state = loadState(runDir);
  if (!state) throw new Error(`no state.json in ${runDir}`);
  const db = leadDb();
  // Hand research imported onto these leads (data.imports) is merged back in, so a re-push never drops it.
  if (db.configured) { const kept = await db.keepImports(workspaceUuid, state.lenders || []); if (kept) console.log(`kept imported research on ${kept} lenders`); }
  const { run, rows } = runToRows(state, { workspaceUuid, runName: path.basename(runDir) });
  console.log(`${run.name} -> workspace '${workspaceUuid || '(not assigned)'}': ${rows.length} lenders (A ${run.grade_a}, B ${run.grade_b}, C ${run.grade_c}, blocked ${run.blocked})`);
  if (DRY) { console.log('dry run: nothing sent'); process.exit(0); }
  await db.upsert({ run, rows });
  console.log(`synced ${rows.length} lenders to the Lead Finder DB`);
} catch (e) {
  console.error(String(e.message || e));
  process.exit(1);
}
