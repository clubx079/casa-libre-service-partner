#!/usr/bin/env node
// Benchmark: how many of a hand-built list's good leads (fit 4-5) our engine already has in a workspace, matched by
// website domain or any 10-digit phone, and the grade we gave them. Leads that only exist because the list itself
// was imported (run_name starting with --exclude-run, default 'hamza_manual') are left out. Read-only.
//
//   node scripts/lender/bench-hamza.js <file.csv> --workspace <uuid> [--min-fit 4] [--exclude-run hamza_manual]
//        [--env-file ~/.secrets/leadfinder-db.env] [--missing-out missing.txt]
import fs from 'node:fs';
import { parseCsv, buildIndex, phone10 } from '../../src/lender/importCsv.js';
import { rootDomainOf } from '../../src/lender/schema.js';
import { leadDb } from '../../src/lender/leadDb.js';
import { dbEnv } from './dbEnv.js';

const args = process.argv.slice(2);
const VALUE_FLAGS = ['--workspace', '--min-fit', '--exclude-run', '--env-file', '--missing-out'];
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const file = args.find((a, i) => !a.startsWith('--') && !VALUE_FLAGS.includes(args[i - 1]));
const workspaceUuid = flag('--workspace');
const minFit = Number(flag('--min-fit') || 4);
const exclude = flag('--exclude-run') || 'hamza_manual';
if (!file || !workspaceUuid) { console.error('usage: node scripts/lender/bench-hamza.js <file.csv> --workspace <uuid> [--min-fit 4]'); process.exit(1); }

const fmt = (m) => Object.entries(m).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ') || '-';
const inc = (m, k) => { m[k] = (m[k] || 0) + 1; };

try {
  const { env } = dbEnv(flag('--env-file'));
  const db = leadDb({ env });
  if (!db.configured) throw new Error('Lead Finder DB settings not found.');
  const theirs = parseCsv(fs.readFileSync(file, 'utf8'));
  const all = await db.matchRows(workspaceUuid);
  const ours = all.filter((r) => !String(r.run_name || '').startsWith(exclude));
  const index = buildIndex(ours);

  const res = { total: theirs.length, good: 0, found: 0, foundGood: 0, byDomain: 0, byPhoneOnly: 0 };
  const grades = {}; const byFit = {}; const byRegion = {}; const missing = [];
  for (const l of theirs) {
    const fit = Number(l.fit_score);
    const good = fit >= minFit;
    if (good) res.good += 1;
    const d = rootDomainOf(l.website);
    const phones = [l.office_phone, l.direct_phone].map(phone10).filter(Boolean);
    const byD = d ? index.byDomain.get(d) : null;
    const o = byD || phones.map((p) => index.byPhone.get(p)).find(Boolean);
    const key = `fit ${fit}`;
    byFit[key] = byFit[key] || { total: 0, found: 0 };
    byFit[key].total += 1;
    if (o) {
      res.found += 1; byFit[key].found += 1;
      if (good) {
        res.foundGood += 1;
        if (byD) res.byDomain += 1; else res.byPhoneOnly += 1;
        inc(grades, o.blocked ? `blocked (${o.blocked})` : o.grade || 'no grade');
        inc(byRegion, l.region || '?');
      }
    } else if (good) missing.push(`${l.lead_id} ${l.company} ${d || '-'} ${l.hq_state}`);
  }

  console.log(`Workspace ${workspaceUuid}: ${all.length} leads, ${ours.length} from our engine (excluding run '${exclude}*'), ${ours.filter((r) => !r.blocked).length} not blocked.`);
  console.log(`List: ${res.total} leads, ${res.good} with fit >= ${minFit}.`);
  console.log(`Found in our DB: ${res.found} of ${res.total} overall; ${res.foundGood} of ${res.good} good ones (${res.good ? Math.round((100 * res.foundGood) / res.good) : 0}%) - by domain ${res.byDomain}, by phone only ${res.byPhoneOnly}.`);
  console.log(`Our grade for the good ones we have: ${fmt(grades)}`);
  console.log(`By fit: ${Object.entries(byFit).sort().map(([k, v]) => `${k}: ${v.found}/${v.total}`).join(', ')}`);
  console.log(`Good ones found, by region: ${fmt(byRegion)}`);
  if (flag('--missing-out')) { fs.writeFileSync(flag('--missing-out'), missing.join('\n')); console.log(`${missing.length} good leads we don't have -> ${flag('--missing-out')}`); }
  else console.log(`Good leads we don't have: ${missing.length} (sample: ${missing.slice(0, 5).join(' | ')})`);
} catch (e) {
  console.error(String(e.message || e));
  process.exit(1);
}
