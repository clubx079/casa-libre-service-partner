// "Good enough for paid data": the free facts a lead must pass before we spend money on it. Pure (no network).
//
// Every paid call needs:
//   1. not blocked (bank, credit union, not a lender, pure broker, bot wall)
//   2. lender type is not bank / credit union / not a lender
//   3. no permanent C reason: site does not load, big lender, already markets heavily, high-traffic site,
//      website may belong to a namesake. ("No decision maker" / "no contact" are not permanent: those are what the
//      paid steps try to fix.)
// Then per provider:
//   DataForSEO       final grade in the allowed grades (default A and B) and points >= the minimum
//   Claude sentence  final grade in the allowed grades (default A and B)
//   MillionVerifier  checks 1-3 together; only owner addresses, at most N per lead
// Claude type / team-page checks keep their own triggers (rules unsure, unclear page) plus 1-3 where known.

export const PEOPLE_CAPS = /no decision maker|no contact/i;
const BAD_TYPES = new Set(['bank', 'credit_union', 'not_lender']);

/** Research can't help (or would describe another company), also when the daily schedule researches every lead in full. */
export const HOPELESS_CAPS = /namesake|does not load|parked|^type |^blocked/i;

/** Permanent C reasons (caps that paid data can't change). */
export function permanentCaps(lender) {
  return (lender?.score?.caps || []).filter((c) => !PEOPLE_CAPS.test(c));
}

/** Rules 1-3. `all` = full research for every lead (daily schedule): only hopeless ones are left out. Returns { good, reason }. */
export function leadQuality(lender, { all = false } = {}) {
  if (!lender) return { good: false, reason: 'no lead' };
  if (lender.blocked) return { good: false, reason: `blocked: ${lender.blocked}` };
  if (BAD_TYPES.has(lender.type)) return { good: false, reason: `type ${lender.type}` };
  if (lender.signals?.site?.reachable === false) return { good: false, reason: 'website does not load' };
  const caps = permanentCaps(lender).filter((c) => !all || HOPELESS_CAPS.test(c));
  if (caps.length) return { good: false, reason: `already C: ${caps.join('; ')}` };
  return { good: true, reason: null };
}

/**
 * Business leads (searches, src/business/engine.js) have no lender type, score or grade: paid checks
 * (MillionVerifier on owner addresses, Claude team-page checks) need only: not blocked, an own website domain,
 * and a site that loads. Returns { good, reason }.
 */
export function businessLeadQuality(rec) {
  if (!rec) return { good: false, reason: 'no lead' };
  if (rec.blocked) return { good: false, reason: `blocked: ${rec.blocked}` };
  if (!rec.domain) return { good: false, reason: 'no own website domain' };
  if (rec.signals?.site?.reachable === false) return { good: false, reason: 'website does not load' };
  return { good: true, reason: null };
}

/** The gate for this kind of record (business search lead or lender). */
export const leadQualityFor = (rec, opts) => (rec?.kind === 'business' ? businessLeadQuality(rec) : leadQuality(rec, opts));

/**
 * Should this lead get DataForSEO? `score` = computeScore() result for the lead now ({ grade, points, caps }).
 * Returns { ok, reason }.
 */
export function dataForSeoGate(lender, score, settings, { all = false } = {}) {
  const q = leadQuality({ ...lender, score: { ...(lender.score || {}), caps: score?.caps || lender.score?.caps || [] } }, { all });
  if (!q.good) return { ok: false, reason: q.reason };
  if (!lender.domain) return { ok: false, reason: 'no website' };
  if (all) return { ok: true, reason: null };
  const grades = settings?.grades || ['A', 'B'];
  if (!grades.includes(score?.grade)) return { ok: false, reason: `grade ${score?.grade || '?'} (DataForSEO only for grade ${grades.join(' and ')})` };
  const min = Number(settings?.minPoints) || 0;
  if (min && (score?.points ?? 0) < min) return { ok: false, reason: `${score?.points ?? 0} points (minimum ${min})` };
  return { ok: true, reason: null };
}

/** Should Claude write the "why they fit" sentence for this grade? */
export function whyFitGate(grade, settings) {
  const grades = settings?.whyFitGrades || ['A', 'B'];
  return grades.includes(grade);
}
