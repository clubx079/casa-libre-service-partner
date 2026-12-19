// Budget guard for the Connected-apps API (pure). Budgets are the owner's call: through the API a budget may always
// be lowered, but raised (a higher number, "no limit", or a provider turned on) only up to the ceiling the owner
// set for that key in Lead Gen itself (Settings > Connected apps). Without a ceiling nothing can be raised.

const LIMIT_FIELDS = ['dailyLimit', 'monthlyLimit'];
export const SCHEDULE_BUDGET_FIELDS = ['maxSpendUsd', 'maxEmailChecks'];

/** Returns null when allowed, else the English reason. current/next: provider settings; ceiling: { dailyLimit?, monthlyLimit? }. */
export function paidRaiseProblem(current = {}, patch = {}, ceiling = {}, label = 'this provider') {
  if (patch.enabled === true && current.enabled === false) return `Turning ${label} on raises its budget; only the owner can do that in Lead Gen.`;
  for (const k of LIMIT_FIELDS) {
    if (patch[k] === undefined) continue;
    const next = patch[k] === '' ? null : patch[k];
    const cur = current[k] ?? null;
    if (next === null) { if (cur !== null) return `Removing the ${k === 'dailyLimit' ? 'daily' : 'monthly'} limit of ${label} raises its budget; only the owner can do that in Lead Gen.`; continue; }
    const n = Number(next);
    if (!Number.isFinite(n)) continue; // cleanSettings reports it
    const raising = cur === null ? false : n > Number(cur);
    if (!raising) continue;
    const cap = ceiling?.[k];
    if (cap == null) return `The ${k === 'dailyLimit' ? 'daily' : 'monthly'} budget of ${label} can only be raised by the owner in Lead Gen (no ceiling set for this key).`;
    if (n > cap) return `The ${k === 'dailyLimit' ? 'daily' : 'monthly'} budget of ${label} can be raised to at most ${cap} with this key (owner's ceiling).`;
  }
  return null;
}

/** Same rule for the daily schedule's spend limits. */
export function scheduleRaiseProblem(current = {}, patch = {}, ceiling = {}) {
  for (const k of SCHEDULE_BUDGET_FIELDS) {
    if (patch[k] === undefined) continue;
    const n = Number(patch[k]);
    if (!Number.isFinite(n) || n <= Number(current[k] ?? Infinity)) continue;
    const cap = ceiling?.[k];
    const label = k === 'maxSpendUsd' ? 'paid API spend per day of the daily schedule' : 'email checks per day of the daily schedule';
    if (cap == null) return `The ${label} can only be raised by the owner in Lead Gen (no ceiling set for this key).`;
    if (n > cap) return `The ${label} can be raised to at most ${cap} with this key (owner's ceiling).`;
  }
  return null;
}
