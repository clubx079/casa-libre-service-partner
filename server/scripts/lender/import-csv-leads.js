#!/usr/bin/env node
// Import a hand-built lender list (CSV with Hamza's 62 columns) into the Lead Finder DB for one workspace.
// DRY RUN by default: prints what would be inserted, merged (with the fields) and skipped (with why). Nothing is
// written without --apply.
//
//   node scripts/lender/import-csv-leads.js <file.csv> --workspace <uuid> [--apply]
//        [--source hamza_manual_2026_12_10] [--layer "Hamza manual research list"] [--lead-source airosofts_db|rep_sourced]
//        [--grade fit|engine] [--env-file ~/.secrets/leadfinder-db.env] [--out plan.json] [--verbose]
//
// De-duplicates against the workspace's leads by website domain and by any 10-digit phone; a duplicate only gets
// our EMPTY fields filled (our values are never overwritten, both sources are kept). Guessed emails are never
// imported. The import is stored on each lead (data.imports) so a later run re-sync keeps it.
import fs from 'node:fs';
import path from 'node:path';
import { parseCsv, planImport, mergeMissing, DEFAULT_SOURCE, DEFAULT_LAYER } from '../../src/lender/importCsv.js';
import { leadDb, toLeadRow } from '../../src/lender/leadDb.js';
import { dbEnv } from './dbEnv.js';

const args = process.argv.slice(2);
const VALUE_FLAGS = ['--workspace', '--source', '--layer', '--lead-source', '--grade', '--env-file', '--out'];
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const file = args.find((a, i) => !a.startsWith('--') && !VALUE_FLAGS.includes(args[i - 1]));
const workspaceUuid = flag('--workspace');
const APPLY = args.includes('--apply');
const VERBOSE = args.includes('--verbose');
const source = flag('--source') || DEFAULT_SOURCE;
const layer = flag('--layer') || DEFAULT_LAYER;
const gradeMode = flag('--grade') === 'engine' ? 'engine' : 'fit';
const leadSource = flag('--lead-source');
if (!file || !workspaceUuid) {
  console.error('usage: node scripts/lender/import-csv-leads.js <file.csv> --workspace <uuid> [--apply] [--source tag] [--grade fit|engine] [--out plan.json]');
  process.exit(1);
}

const count = (arr, f) => arr.reduce((m, x) => { const k = f(x); m[k] = (m[k] || 0) + 1; return m; }, {});
const fmt = (m) => Object.entries(m).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ') || '-';

try {
  const { env, from } = dbEnv(flag('--env-file'));
  const db = leadDb({ env });
  if (!db.configured) throw new Error('Lead Finder DB settings not found (LEADFINDER_DB_URL / LEADFINDER_DB_SECRET_KEY in the environment or --env-file).');
  const now = new Date().toISOString();
  const csv = parseCsv(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  const ours = await db.matchRows(workspaceUuid);
  const plan = planImport(csv, ours, { source, layer, leadSource, gradeMode, now });

  // Fields each merge would add (needs our full records).
  const full = new Map((await db.getMany(workspaceUuid, plan.merges.map((m) => m.ourId))).map((r) => [r.id, r]));
  for (const m of plan.merges) {
    const row = full.get(m.ourId);
    m.existing = row || null;
    m.fields = row ? mergeMissing(row.data || {}, m.lender).fields : [];
  }

  console.log(`${APPLY ? 'APPLY' : 'DRY RUN (nothing written; add --apply to write)'}: ${path.basename(file)} -> workspace ${workspaceUuid}, source '${source}', grade from ${gradeMode === 'fit' ? 'the fit score' : 'our scorer'}${from ? `, DB settings from ${from === 'environment' ? 'the environment' : path.basename(from)}` : ''}`);
  console.log(`Rows parsed: ${plan.parsed}. Our leads in the workspace: ${ours.length} (${ours.filter((r) => !r.blocked).length} not blocked).`);
  const ins = plan.inserts.map((x) => x.lender);
  console.log(`\nWould insert: ${ins.length} new leads - grades ${fmt(count(ins, (l) => l.score?.grade || 'none'))}; engine grade on the imported facts ${fmt(count(ins, (l) => l.score?.engine?.grade || 'none'))}`);
  console.log(`  with a named contact ${ins.filter((l) => l.decisionMaker).length}, owner email (published) ${ins.filter((l) => l.contacts?.owner?.email).length}, owner direct phone ${ins.filter((l) => l.contacts?.owner?.phone).length}, any phone ${ins.filter((l) => l.contacts?.owner?.phone || l.contacts?.business?.phones?.length).length}`);
  if (VERBOSE) for (const x of plan.inserts) console.log(`  + ${x.ref} ${x.lender.company} (${x.lender.id}) grade ${x.lender.score?.grade}`);

  console.log(`\nWould merge into our leads: ${plan.merges.length} (by domain ${plan.merges.filter((m) => m.by === 'domain').length}, by phone ${plan.merges.filter((m) => m.by === 'phone').length}); ${plan.merges.filter((m) => m.fields.some((f) => !f.startsWith('manualResearch'))).length} gain at least one field`);
  console.log(`  fields added: ${fmt(count(plan.merges.flatMap((m) => m.fields.filter((f) => !f.startsWith('manualResearch'))), (f) => f.replace(/ \(.*\)$/, '')))}`);
  for (const m of plan.merges) {
    const f = m.fields.filter((x) => !x.startsWith('manualResearch'));
    console.log(`  ~ ${m.ref} ${m.company} -> ${m.ourId} (ours: ${m.ourGrade || 'no grade'}, matched by ${m.by}${m.conflict ? `; a phone also matches ${m.conflict}` : ''}): ${f.length ? f.join(', ') : 'nothing missing (hand research kept beside ours)'}`);
  }

  console.log(`\nSkipped: ${plan.skipped.length}`);
  for (const s of plan.skipped) console.log(`  - ${s.ref} ${s.company || ''}: ${s.reason}`);

  const rejected = [...ins, ...plan.merges.map((m) => m.lender)].flatMap((l) => (l.trace || []).filter((e) => e.result === 'rejected'));
  if (rejected.length) {
    console.log(`\nFacts not imported: ${rejected.length}`);
    for (const e of rejected) console.log(`  - ${e.field}: ${e.detail}`);
  }

  if (flag('--out')) {
    const out = { at: now, file: path.resolve(file), workspaceUuid, source, parsed: plan.parsed,
      inserts: plan.inserts.map((x) => ({ ref: x.ref, id: x.lender.id, company: x.lender.company, grade: x.lender.score?.grade, engineGrade: x.lender.score?.engine?.grade })),
      merges: plan.merges.map((m) => ({ ref: m.ref, company: m.company, ourId: m.ourId, ourGrade: m.ourGrade, by: m.by, conflict: m.conflict, fields: m.fields })),
      skipped: plan.skipped };
    fs.writeFileSync(flag('--out'), JSON.stringify(out, null, 2));
    console.log(`\nPlan written to ${flag('--out')}`);
  }

  if (!APPLY) process.exit(0);

  // ---------- write ----------
  const rows = [];
  for (const x of plan.inserts) {
    const l = x.lender;
    l.imports = [{ source, ref: x.ref, at: now, fields: ['new lead'], record: JSON.parse(JSON.stringify(l)) }];
    rows.push(toLeadRow(l, { workspaceUuid, runName: source, now }));
  }
  for (const m of plan.merges) {
    if (!m.existing) continue;
    const ourData = m.existing.data || {};
    const { merged } = mergeMissing(ourData, m.lender);
    merged.imports = [...(ourData.imports || []).filter((i) => i.source !== source), { source, ref: m.ref, at: now, fields: m.fields, record: m.lender }];
    delete merged.research; // recomputed from the merged record
    rows.push(toLeadRow(merged, { workspaceUuid, jobId: m.existing.job_id || null, runName: m.existing.run_name || source, rank: m.existing.rank ?? null, now }));
  }
  const g = (x) => rows.filter((r) => r.run_name === source && r.grade === x).length;
  const run = {
    workspace_uuid: workspaceUuid, name: source, job_id: null, run_at: now,
    states: [...new Set(plan.inserts.map((x) => x.lender.hq?.state).filter(Boolean))].sort(),
    lenders: plan.inserts.length, grade_a: g('A'), grade_b: g('B'), grade_c: g('C'), blocked: 0, report: null, synced_at: now,
  };
  await db.upsert({ run, rows });
  console.log(`\nWrote ${rows.length} leads (${plan.inserts.length} new, ${rows.length - plan.inserts.length} merged) to workspace ${workspaceUuid}.`);
} catch (e) {
  console.error(String(e.message || e));
  process.exit(1);
}
