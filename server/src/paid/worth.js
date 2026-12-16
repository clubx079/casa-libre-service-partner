// "Can this lender still become a good lead?" Asked before every paid call of a daily schedule round.
//
// The free research runs for every lender. Money is spent only while a lender can still meet everything the schedule
// asks of a good lead (rule = { grades, required, minPoints }, from the schedule's settings). What free research has
// settled for good (no owner found, no business address published, too few points, already a heavy advertiser, website
// down) can't be changed by a paid answer, so such a lender costs nothing and is saved as an "other" lead.
//
// The rule never decides what a good lead is (schedule/rules.js isGoodLead does); it only says when paying is pointless.
import { computeScore } from '../lender/score.js';
import { toLeadRow } from '../lender/leadDb.js';
import { DATA_POINTS } from '../lender/schedule/rules.js';
import { leadQuality, PEOPLE_CAPS } from './gate.js';

// Steps in the order they run, with what is not settled yet at that moment (found by this step or a later one).
const LATER = { final: ['traffic', 'google_ads'] }; // DataForSEO can still bring these two
LATER.business_email = [...LATER.final, 'business_email', 'owner_phone', 'owner_linkedin', 'whatsapp'];
LATER.owner_email = [...LATER.business_email, 'owner_email'];
LATER.people = [...LATER.owner_email, 'owner_name', 'business_phone'];

const LABEL = {
  website: 'no website', owner_name: 'no owner found', owner_email: 'no owner email confirmed', business_email: 'no business email published',
  owner_phone: 'no owner phone', owner_linkedin: 'no owner LinkedIn', business_phone: 'no business phone', reviews: 'no Google reviews', meta_pixel: 'website code not read',
  loan_types: 'no loan types found', whatsapp: 'no WhatsApp', traffic: 'no traffic data', google_ads: 'Google Ads not known',
};

/** The lender as it would look if everything still open at this step worked out. */
function bestCase(l, step) {
  const out = { ...l, stages: { ...(l.stages || {}), people: l.stages?.people || 'now', contacts: 'now' } };
  if (step === 'people' && !l.decisionMaker) out.decisionMaker = { name: 'Not known yet', confirmed: true };
  if (step === 'people' || step === 'owner_email') {
    out.contacts = { ...(l.contacts || {}), owner: { ...(l.contacts?.owner || {}), email: { value: 'not-known-yet', status: 'verified' } } };
  }
  return out;
}

/**
 * step: 'people' (before the owner search) | 'owner_email' | 'business_email' | 'final' (all contacts known).
 * opts.businessEmails: how many published business addresses there are to choose from (the contacts stage knows).
 * opts.ownerPublished: the owner's address is published, so the lead may count as good without paying for it.
 * Returns { ok, reason, points }: points = the most the lender can reach from here.
 */
export function canStillBeGood(lender, rule, step = 'final', { businessEmails = null, ownerPublished = false } = {}) {
  const best = bestCase(lender, step);
  const score = computeScore(best);
  const no = (reason) => ({ ok: false, reason, points: score.points });
  // Weak fit accepted as a good lead (schedule setting): only the hopeless reasons count then.
  const q = leadQuality({ ...best, score: { ...score } }, { all: rule.grades.includes('C') });
  if (!q.good) return no(q.reason.replace(/^already C: /, ''));
  const row = toLeadRow({ ...best, score: { ...(lender.score || {}), grade: score.grade, points: score.points } });
  for (const k of rule.required) if (!LATER[step].includes(k) && !DATA_POINTS[k].has(row, best)) return no(LABEL[k] || `no ${k}`);
  if (rule.required.includes('business_email') && businessEmails === 0) return no(LABEL.business_email);
  const people = score.caps.find((c) => PEOPLE_CAPS.test(c));
  if (people && !rule.grades.includes('C')) return no(people === 'no decision maker' ? LABEL.owner_name : people);
  // The minimum fit only saves the search for an owner address. A lead that has one already can count as good, and a
  // good lead always gets its addresses checked, whatever the minimum is.
  const tooFew = ['people', 'owner_email'].includes(step) && !ownerPublished && score.points < (Number(rule.minPoints) || 0);
  if (!rule.grades.includes(score.grade) || tooFew) return no(`fit too weak (${score.points} points at best)`);
  return { ok: true, reason: null, points: score.points };
}

/** Keep the answer on the lender (shown in its research trail and counted per round). Returns it. */
export function noteWorth(lender, worth, step) {
  lender.paidFor = { ok: worth.ok, reason: worth.reason, step, points: worth.points };
  return worth;
}

/** Counts for a run: { yes, no, why: { 'no owner found': 12 } }; null when the run had no such rule. */
export function worthCounts(lenders = []) {
  const seen = lenders.filter((l) => !l.blocked && l.paidFor);
  if (!seen.length) return null;
  const why = {};
  for (const l of seen) if (!l.paidFor.ok) { const k = l.paidFor.reason.replace(/[:(].*$/, '').trim(); why[k] = (why[k] || 0) + 1; }
  // "yes" = passed the first paid question, also when a later answer ended it.
  return { yes: seen.filter((l) => l.paidFor.ok || ['business_email', 'final'].includes(l.paidFor.step)).length, no: seen.filter((l) => !l.paidFor.ok && !['business_email', 'final'].includes(l.paidFor.step)).length, why };
}
