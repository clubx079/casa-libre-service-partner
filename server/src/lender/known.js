// Lenders we already have (skip known): the same id or website domain, the same company name (legal suffixes
// ignored), or the same business phone. One Set of keys, built from the workspace's lender_leads rows.
// A new find that matches is skipped before any paid step, so it never costs anything twice.

const LEGAL = /\b(llc|l\.l\.c|inc|incorporated|corp|corporation|co|company|lp|llp|ltd|limited|pllc|pc)\b\.?/gi;

/** "Noble Mortgage & Investments, LLC" and "Noble Mortgage & Investments L" -> "noblemortgageinvestments". */
export function nameKey(name) {
  const words = String(name || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(LEGAL, ' ').replace(/&/g, ' ').replace(/[^a-z0-9 ]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (words.length > 1 && words[words.length - 1].length === 1) words.pop(); // cut-off suffix ("Investments L")
  const key = words.join('');
  return key.length >= 12 ? key : null; // short names ("ABC Capital") are too common to match on
}

export const phoneKey = (p) => {
  const d = String(p || '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : null;
};

const lenderPhones = (l) => [
  l?.phone,
  ...(l?.contacts?.business?.phones || []).map((p) => p.e164 || p.value),
].map(phoneKey).filter(Boolean);

/** Keys for the stored rows ({ id, domain, company, phone }). */
export function knownKeys(rows = []) {
  const keys = new Set();
  for (const r of rows) {
    if (r.id) keys.add(r.id);
    if (r.domain) keys.add(r.domain);
    const n = nameKey(r.company);
    if (n) keys.add(`name:${n}`);
    for (const p of [r.phone, r.business_phone].map(phoneKey)) if (p) keys.add(`phone:${p}`);
  }
  return keys;
}

/** Why this lender is one we already have, or null. */
export function knownMatch(l, keys) {
  if (!keys?.size || !l) return null;
  if (l.id && keys.has(l.id)) return `already known (${l.id})`;
  if (l.domain && keys.has(l.domain)) return `already known (${l.domain})`;
  for (const n of [l.company, ...(l.discovery?.aliases || [])].map(nameKey).filter(Boolean)) if (keys.has(`name:${n}`)) return `same company name as a lead we have ("${l.company}")`;
  for (const p of lenderPhones(l)) if (keys.has(`phone:${p}`)) return `same phone as a lead we have (${p})`;
  return null;
}
