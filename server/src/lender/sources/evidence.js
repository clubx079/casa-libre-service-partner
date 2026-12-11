// Activity evidence beyond loan counts, kept on lender.discovery.activityEvidence = [{ kind, source, url, date, detail, ... }]
// (kinds and their strength order: schema.ACTIVITY_EVIDENCE, report §3.3). Loan counts stay in lender.activity
// (byRegion) as before; activityEvidenceOf() lists both, strongest first.
import { ACTIVITY_EVIDENCE } from '../schema.js';

export const evidenceRank = (kind) => { const i = ACTIVITY_EVIDENCE.indexOf(kind); return i < 0 ? ACTIVITY_EVIDENCE.length : i; };

const keyOf = (e) => `${e.kind}|${e.url || ''}|${e.date || ''}|${e.license || ''}`;
const order = (a, b) => (evidenceRank(a.kind) - evidenceRank(b.kind)) || String(b.date || '').localeCompare(String(a.date || ''));

/** Union of evidence lists (dedupe on kind+url+date), strongest and newest first. */
export function mergeEvidence(...lists) {
  const seen = new Map();
  for (const list of lists) for (const e of list || []) if (e?.kind && !seen.has(keyOf(e))) seen.set(keyOf(e), { ...e });
  return [...seen.values()].sort(order);
}

/** All activity evidence of a lender, strongest first: stored items + one 'loan_count' item per activity region. */
export function activityEvidenceOf(lender) {
  const counts = (lender?.activity?.byRegion || [])
    .filter((r) => r.loans != null && !/funded deals/i.test(r.period || ''))
    .map((r) => ({ kind: 'loan_count', source: r.source, url: r.url, date: r.lastLoan || null, detail: `${r.loans} loans, ${r.period}${r.scope ? `, ${r.scope}` : ''}` }));
  return mergeEvidence(lender?.discovery?.activityEvidence || [], counts);
}

/** The strongest single piece of activity evidence, or null. */
export const strongestEvidence = (lender) => activityEvidenceOf(lender)[0] || null;
