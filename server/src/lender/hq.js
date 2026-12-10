// Headquarters + lending recency, filled from data other stages already collected (no network).
// HQ only from real addresses (Google profile address, state register filing URL). The states a lender
// LENDS in (directory regions) are kept apart as lender.lendsIn: they are not where the company sits.

const US_STATE = /\b(A[LKZR]|C[AOT]|D[EC]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[AT]|W[AIVY])\b/;

/** "100 Biscayne Blvd Suite 1210, Miami, FL 33132, United States" -> { address, city, state, zip } */
export function parseUsAddress(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  const m = t.match(/^(.*?),\s*([A-Za-z .'-]+),\s*([A-Z]{2})\s+(\d{5})(?:-\d{4})?\b/);
  if (!m || !US_STATE.test(m[3])) return null;
  return { address: t.replace(/,\s*(United States|USA)$/i, ''), street: m[1].trim(), city: m[2].trim(), state: m[3], zip: m[4] };
}

/** State + city from a bizprofile.net register URL: https://www.bizprofile.net/fl/boca-raton/<company> */
export function registerLocation(url) {
  const m = String(url || '').match(/bizprofile\.net\/([a-z]{2})\/([a-z0-9-]+)\//i);
  if (!m || !US_STATE.test(m[1].toUpperCase())) return null;
  const city = m[2].split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  return { state: m[1].toUpperCase(), city, url };
}

/** Fill lender.hq (only empty parts) and lender.lendsIn. Returns the lender. */
export function fillHq(lender) {
  const hq = (lender.hq = lender.hq || { city: null, state: null, address: null });
  const fill = (loc, source, url) => {
    if (!loc) return false;
    if (hq.state && loc.state && hq.state !== loc.state) return false; // disagrees with what we have
    if (hq.city && loc.city && hq.city.toLowerCase() !== loc.city.toLowerCase() && hq.state) return false;
    let changed = false;
    for (const k of ['address', 'city', 'state', 'zip']) if (!hq[k] && loc[k]) { hq[k] = loc[k]; changed = true; }
    if (changed) { hq.source = hq.source || source; hq.url = hq.url || url || null; }
    return changed;
  };
  const gbp = lender.signals?.gbp;
  if (gbp?.address) fill(parseUsAddress(gbp.address), 'google_profile', gbp.url);
  if (!hq.state) {
    const regs = (lender.people || []).flatMap((p) => p.sources || []).filter((s) => /^state_register/.test(s.source));
    for (const s of regs) if (fill(registerLocation(s.url), 'state_register', s.url)) break;
  }
  const lends = new Set([
    lender.discovery?.regionState, ...(lender.discovery?.topStates || []),
    ...(lender.activity?.byRegion || []).map((r) => r.state),
  ].filter(Boolean));
  lender.lendsIn = [...lends];
  return lender;
}

/**
 * Lending recency from recorded-loan regions: newest loan date and loans in the last 90 days
 * (summed over regions; regions can overlap, so it is "at least" that many).
 */
export function fillRecency(lender, now = new Date()) {
  const regs = lender.activity?.byRegion || [];
  if (!lender.activity || !regs.length) return lender;
  const dates = regs.map((r) => r.lastLoan).filter((d) => /^\d{4}-\d{2}-\d{2}/.test(String(d || ''))).sort();
  const last = dates.at(-1) || null;
  const l90 = regs.map((r) => r.last90).filter((n) => Number.isFinite(n));
  lender.activity.lastLoan = last;
  lender.activity.last90 = l90.length ? Math.max(...l90) : null;
  lender.activity.daysSinceLastLoan = last ? Math.round((now - new Date(`${last}T00:00:00Z`)) / 86400000) : null;
  return lender;
}
