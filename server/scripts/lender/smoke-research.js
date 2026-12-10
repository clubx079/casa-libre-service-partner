// Smoke run of the owner-research sources on a COPY of a finished run's A/B lenders.
// Usage: node scripts/lender/smoke-research.js [runFolder=2026-12-10-friday] [grades=A,B] [domain ...]
// Never writes to the source run: output goes to runs/dev-C/research-smoke.json + .txt
import fs from 'node:fs';
import path from 'node:path';
import { runsDir } from '../../src/lender/export.js';
import pLimit from 'p-limit';
import { findDecisionMaker } from '../../src/lender/people/index.js';
import { findContacts } from '../../src/lender/contacts/index.js';
import { researchCompleteness, ownerFamilies } from '../../src/lender/research.js';
import { port25Open } from '../../src/lender/contacts/verify.js';
import { stopSearchHelper } from '../../src/searchHelper.js';

process.env.LENDER_LLM = 'false'; // Claude account has no credit; never call it from the smoke run
const [runName = '2026-12-10-friday', gradesArg = 'A,B', ...only] = process.argv.slice(2);
const grades = gradesArg.split(',');
const OUT = process.env.LENDER_SMOKE_OUT || path.join(runsDir(), 'dev-C');
const src = path.join(runsDir(), runName, 'leads.json');
const all = JSON.parse(fs.readFileSync(src, 'utf8'));
const before = all.filter((l) => grades.includes(l.score?.grade) && (!only.length || only.includes(l.domain)));
const copies = before.map((l) => JSON.parse(JSON.stringify(l)));

console.log(`port 25: ${(await port25Open()) ? 'open' : 'blocked'}; MillionVerifier key: ${process.env.MILLIONVERIFIER_API_KEY ? 'set' : 'not set'}; ${copies.length} lenders`);
const limit = pLimit(2);
const t0 = Date.now();
await Promise.all(copies.map((l) => limit(async () => {
  const s = Date.now();
  try {
    await findDecisionMaker(l, { llm: false });
    await findContacts(l, {});
  } catch (e) { l.notes.push(`smoke: ${e.stack?.split('\n').slice(0, 2).join(' ')}`); }
  console.log(`${String(l.domain).padEnd(30)} ${((Date.now() - s) / 1000).toFixed(0)}s`);
})));

function stats(list) {
  const n = (f) => list.filter(f).length;
  const email = (st) => n((l) => l.contacts?.owner?.email?.status === st);
  return {
    lenders: list.length,
    decisionMaker: n((l) => l.decisionMaker),
    confirmed2: n((l) => ownerFamilies(l).length >= 2),
    confirmed3: n((l) => ownerFamilies(l).length >= 3),
    ownerEmailVerified: email('verified'),
    ownerEmailPublished: n((l) => /^(published|grok_published)/.test(l.contacts?.owner?.email?.source || '')),
    ownerEmailCatchAll: email('catch_all'),
    ownerEmailGuess: email('guess'),
    ownerPhone: n((l) => l.contacts?.owner?.phone),
    ownerLinkedin: n((l) => l.linkedin?.owner?.url),
    ownerLinkedinConfirmed: n((l) => l.linkedin?.owner?.confidence === 'confirmed'),
    companyLinkedin: n((l) => l.linkedin?.company?.url),
    registerEvidence: n((l) => (l.decisionMaker?.sources || []).some((s) => /^state_register/.test(s.source))),
    mentionEvidence: n((l) => (l.decisionMaker?.sources || []).some((s) => /^(search_mention|state_register_search)$/.test(s.source))),
    hqFound: n((l) => l.hqFound),
    researchAvg: Math.round(list.reduce((a, l) => a + researchCompleteness(l).score, 0) / (list.length || 1)),
  };
}
const b = stats(before); const a = stats(copies);
const lines = [`Research smoke on ${runName} (${grades.join('/')}) — ${((Date.now() - t0) / 1000).toFixed(0)}s`, '', 'metric                     before  after'];
for (const k of Object.keys(a)) lines.push(`${k.padEnd(26)} ${String(b[k]).padStart(6)}  ${String(a[k]).padStart(5)}`);
lines.push('', 'Per lender (after):');
for (const l of copies) {
  const old = before.find((x) => x.id === l.id);
  const dm = l.decisionMaker; const e = l.contacts?.owner?.email; const p = l.contacts?.owner?.phone; const li = l.linkedin?.owner;
  const changed = old?.decisionMaker?.name !== dm?.name ? ` [DM was ${old?.decisionMaker?.name || '-'}]` : '';
  lines.push(`${l.domain}: DM ${dm ? `${dm.name} (${dm.title}) fams=${ownerFamilies(l).join('+')}` : '-'}${changed} | email ${e ? `${e.value} ${e.status} ${e.source}` : '-'} | phone ${p ? `${p.value} ${p.source}/${p.confidence}` : '-'} | LI ${li ? li.confidence : '-'} | hq ${l.hqFound ? `${l.hqFound.state}:${l.hqFound.source}` : '-'} | research ${researchCompleteness(l).score}`);
  for (const h of l.mentions?.hits || []) lines.push(`    mention ${h.source}: ${h.url} — ${h.quote.slice(0, 120)}`);
  if (l.mentions?.emails?.length) lines.push(`    web emails: ${l.mentions.emails.map((x) => x.value).join(', ')}`);
}
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'research-smoke.json'), JSON.stringify(copies, null, 2));
fs.writeFileSync(path.join(OUT, 'research-smoke.txt'), lines.join('\n'));
console.log(lines.join('\n'));
stopSearchHelper();
process.exit(0);
