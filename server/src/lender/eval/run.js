// Evaluate a run against the hand-verified gold set (eval/gold.json).
// CLI: node src/lender/eval/run.js <run name or folder>   (prints markdown)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normCompany, normName, rootDomainOf, sameName } from '../schema.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const GOLD_FILE = path.join(here, 'gold.json');

export function loadGold(file = GOLD_FILE) {
  const g = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Array.isArray(g) ? g : g.lenders || [];
}

/** Gold lenders as seed records for `--only-gold` runs (stages 2+). */
export function goldSeeds(gold = loadGold()) {
  return gold.map((g) => ({
    company: g.company,
    domain: rootDomainOf(g.domain || g.website),
    website: g.website || (g.domain ? `https://${g.domain}` : null),
    hq: { city: g.hq?.city || null, state: g.hq?.state || null, address: null },
    discoveredFrom: [{ source: 'gold', url: g.website || null, detail: 'gold set seed' }],
  }));
}

export const normTitle = (t) => String(t || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z]+/g, ' ').replace(/\b(the|of|and)\b/g, ' ').replace(/\s+/g, ' ').trim();
const TITLE_KEYS = ['owner', 'founder', 'ceo', 'chief executive', 'president', 'managing member', 'managing partner', 'managing director', 'principal', 'partner'];
const titleKeys = (t) => { const n = normTitle(t).replace(/co founder/g, 'founder').replace(/cofounder/g, 'founder'); return new Set(TITLE_KEYS.filter((k) => new RegExp(`\\b${k}\\b`).test(n))); };

/** Exact after normalisation, or sharing a leadership keyword ("Founder & CEO" ~ "CEO"). */
export function titleMatch(pred, gold) {
  if (!pred || !gold) return { exact: false, compatible: false };
  const exact = normTitle(pred) === normTitle(gold);
  const a = titleKeys(pred); const b = titleKeys(gold);
  return { exact, compatible: exact || [...a].some((k) => b.has(k)) };
}

export function normLinkedin(url) {
  if (!url) return null;
  const m = String(url).toLowerCase().match(/linkedin\.com\/(in|company|pub)\/([^/?#]+)/);
  return m ? `${m[1]}/${decodeURIComponent(m[2]).replace(/\/$/, '')}` : null;
}

function matchLender(gold, byDomain, byName) {
  const d = rootDomainOf(gold.domain || gold.website || gold.id);
  if (d && byDomain.has(d)) return byDomain.get(d);
  const n = normCompany(gold.company);
  return (n && byName.get(n)) || null;
}

function metric() { return { gold: 0, predicted: 0, correct: 0, wrong: [] }; }
const finish = (m) => ({
  ...m,
  precision: m.predicted ? m.correct / m.predicted : null,
  coverage: m.gold ? m.correct / m.gold : null,
  recall: m.gold ? m.predicted / m.gold : null,
});

/**
 * Compare a run's lenders to the gold set. Per field: gold = gold lenders with that fact,
 * predicted = of those, how many the run filled, correct = how many match.
 * precision = correct / predicted, coverage = correct / gold.
 */
export function evaluateRun(lenders, gold = loadGold()) {
  const byDomain = new Map(); const byName = new Map();
  for (const l of lenders || []) {
    const d = rootDomainOf(l.domain || l.website);
    if (d && !byDomain.has(d)) byDomain.set(d, l);
    const n = normCompany(l.company);
    if (n && !byName.has(n)) byName.set(n, l);
  }
  const m = {
    decisionMakerExact: metric(), decisionMakerLoose: metric(), title: metric(), titleCompatible: metric(),
    linkedinOwner: metric(), linkedinCompany: metric(), googleAds: metric(), grade: metric(), blockedBig: metric(), type: metric(),
  };
  const ownerEmailStatus = {};
  const unmatched = []; const perLender = [];
  let matched = 0;

  for (const g of gold) {
    const l = matchLender(g, byDomain, byName);
    if (!l) { unmatched.push(g.id || g.company); continue; }
    matched += 1;
    const row = { id: g.id, company: g.company, issues: [] };
    const dm = l.decisionMaker;
    const gdm = g.decisionMaker;
    const big = g.expect?.blocked === 'big_lender';

    if (gdm?.name) {
      for (const [key, eq] of [['decisionMakerExact', (a, b) => normName(a) === normName(b)], ['decisionMakerLoose', sameName]]) {
        m[key].gold += 1;
        if (dm?.name) {
          m[key].predicted += 1;
          if (eq(dm.name, gdm.name)) m[key].correct += 1;
          else { m[key].wrong.push(`${g.id}: got "${dm.name}", gold "${gdm.name}"`); if (key === 'decisionMakerLoose') row.issues.push(`DM "${dm.name}" != "${gdm.name}"`); }
        }
      }
      if (gdm.title) {
        m.title.gold += 1; m.titleCompatible.gold += 1;
        if (dm?.title && sameName(dm.name, gdm.name)) {
          m.title.predicted += 1; m.titleCompatible.predicted += 1;
          const t = titleMatch(dm.title, gdm.title);
          if (t.exact) m.title.correct += 1; else m.title.wrong.push(`${g.id}: "${dm.title}" vs "${gdm.title}"`);
          if (t.compatible) m.titleCompatible.correct += 1; else m.titleCompatible.wrong.push(`${g.id}: "${dm.title}" vs "${gdm.title}"`);
        }
      }
    } else if (!big && dm?.name) {
      row.issues.push(`DM "${dm.name}" not in gold (unverified)`);
    }

    for (const [key, gv, pv] of [['linkedinOwner', g.linkedinOwner?.url, l.linkedin?.owner?.url], ['linkedinCompany', g.linkedinCompany?.url, l.linkedin?.company?.url]]) {
      if (!gv) continue;
      m[key].gold += 1;
      if (pv) {
        m[key].predicted += 1;
        if (normLinkedin(pv) === normLinkedin(gv)) m[key].correct += 1;
        else { m[key].wrong.push(`${g.id}: ${pv} vs ${gv}`); row.issues.push(`${key} wrong`); }
      }
    }

    if (g.googleAds && typeof g.googleAds.running === 'boolean') {
      m.googleAds.gold += 1;
      const pv = l.signals?.googleAds?.running;
      if (typeof pv === 'boolean') {
        m.googleAds.predicted += 1;
        if (pv === g.googleAds.running) m.googleAds.correct += 1; else m.googleAds.wrong.push(`${g.id}: got ${pv}, gold ${g.googleAds.running}`);
      }
    }

    if (big) {
      // Big lenders must end up blocked, or at least graded C.
      m.blockedBig.gold += 1; m.blockedBig.predicted += 1;
      if (l.blocked || l.score?.grade === 'C') m.blockedBig.correct += 1;
      else { m.blockedBig.wrong.push(`${g.id}: not blocked, grade ${l.score?.grade || '-'}`); row.issues.push('big lender not blocked'); }
    } else if (g.expect?.grade) {
      m.grade.gold += 1;
      if (l.score?.grade) {
        m.grade.predicted += 1;
        if (l.score.grade === g.expect.grade) m.grade.correct += 1; else m.grade.wrong.push(`${g.id}: got ${l.score.grade}, gold ${g.expect.grade}`);
      }
      if (l.blocked) row.issues.push(`blocked as ${l.blocked} (gold: small lender)`);
    }
    if (g.expect?.type && !big) {
      m.type.gold += 1;
      if (l.type && l.type !== 'unknown') {
        m.type.predicted += 1;
        if (l.type === g.expect.type) m.type.correct += 1; else m.type.wrong.push(`${g.id}: got ${l.type}, gold ${g.expect.type}`);
      }
    }
    if (!big) {
      const s = l.contacts?.owner?.email?.status || 'none';
      ownerEmailStatus[s] = (ownerEmailStatus[s] || 0) + 1;
      // Gold DM known but our owner email is for somebody else? flag it.
      if (gdm?.name && l.contacts?.owner?.email && dm?.name && !sameName(dm.name, gdm.name)) row.issues.push('owner email belongs to a wrong decision maker');
    }
    perLender.push(row);
  }

  const fields = Object.fromEntries(Object.entries(m).map(([k, v]) => [k, finish(v)]));
  const summary = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, { precision: v.precision, coverage: v.coverage, n: v.gold }]));
  return { goldSize: gold.length, matched, unmatched, fields, ownerEmailStatus, perLender, summary };
}

const p = (x) => (x == null ? '-' : `${Math.round(x * 100)}%`);
const LABELS = {
  decisionMakerExact: 'Decision maker name (exact, normalised)',
  decisionMakerLoose: 'Decision maker name (first + last)',
  title: 'Title (exact)',
  titleCompatible: 'Title (same role keyword)',
  linkedinOwner: 'Owner LinkedIn URL',
  linkedinCompany: 'Company LinkedIn URL',
  googleAds: 'Runs Google Ads',
  grade: 'Grade (small lenders)',
  blockedBig: 'Big lenders blocked or C',
  type: 'Lender type',
};

export function formatEvalMarkdown(r) {
  const out = [];
  out.push(`Gold lenders: ${r.goldSize}, found in run: ${r.matched}${r.unmatched.length ? ` (missing: ${r.unmatched.slice(0, 12).join(', ')}${r.unmatched.length > 12 ? ', ...' : ''})` : ''}.`, '');
  out.push('| Field | Gold facts | Filled | Correct | Precision | Coverage |', '|---|---|---|---|---|---|');
  for (const [k, v] of Object.entries(r.fields)) {
    if (!v.gold) { out.push(`| ${LABELS[k] || k} | 0 | - | - | - | - |`); continue; }
    out.push(`| ${LABELS[k] || k} | ${v.gold} | ${v.predicted} | ${v.correct} | ${p(v.precision)} | ${p(v.coverage)} |`);
  }
  out.push('', 'Owner email status (small gold lenders): ' + (Object.entries(r.ownerEmailStatus).map(([k, n]) => `${k} ${n}`).join(', ') || '-'));
  const wrong = Object.entries(r.fields).flatMap(([k, v]) => v.wrong.slice(0, 8).map((w) => `- ${LABELS[k] || k}: ${w}`));
  if (wrong.length) out.push('', 'Mismatches:', ...wrong);
  return out.join('\n');
}

// ---------- CLI ----------
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  // No import of export.js here (it imports this file; a cycle would deadlock the top-level await).
  const arg = process.argv[2];
  const root = process.env.LENDER_RUNS_DIR || path.resolve(here, '..', '..', '..', '..', 'runs');
  const dir = arg && [path.resolve(arg), path.join(root, arg)].find((d) => fs.existsSync(path.join(d, 'state.json')));
  if (!dir) { console.error('Usage: node src/lender/eval/run.js <run folder or full run name> (or scripts/lender/eval.js <name>)'); process.exit(1); }
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  console.log(formatEvalMarkdown(evaluateRun(state?.lenders || [])));
}
