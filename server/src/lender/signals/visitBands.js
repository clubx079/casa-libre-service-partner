// ESTIMATED monthly visits band for a lender's website, from free popularity data (no Google API, no paid data).
// Never a point number: a range, the basis it came from, and a confidence (never 'high').
//
// Main input: the CrUX bucket (crux.js = real Chrome usage). Supporting: Tranco rank, Common Crawl link rank.
//
// CALIBRATION (2026-12-11): our own websites' real GA4 sessions per month (read once from GA4, read-only), looked
// up in the CrUX 2026-11 lists. CrUX month 2026-11 = November traffic, so November sessions are the match.
// Site labels instead of domains; sessions rounded.
export const CALIBRATION = [
  // label                              Sep     Oct     Nov    CrUX 2026-11   Tranco   CC link rank
  { site: 'real-estate portal (PY)',     sep: null, oct: 5000, nov: 6100, crux: 5_000_000, tranco: null, cc: null },
  { site: 'lender site (US)',            sep: 4700, oct: 5100, nov: 1700, crux: 50_000_000, tranco: null, cc: 71_000_000 },
  { site: 'real-estate portal (UY sub)', sep: null, oct: 50, nov: 510, crux: 50_000_000, tranco: null, cc: 67_000_000 },
  { site: 'real-estate portal (BO)',     sep: null, oct: 170, nov: 400, crux: 50_000_000, tranco: null, cc: null },
  { site: 'deal marketplace (US)',       sep: 260, oct: 280, nov: 355, crux: null, tranco: null, cc: 88_000_000 },
  { site: 'seller funnel (KY sub)',      sep: 110, oct: 160, nov: 235, crux: null, tranco: null, cc: null },
  { site: 'real-estate portal (VE)',     sep: null, oct: 55, nov: 130, crux: null, tranco: null, cc: null },
  { site: 'SaaS marketing site (US)',    sep: 260, oct: 115, nov: 105, crux: null, tranco: null, cc: 82_000_000 },
  { site: 'seller funnel (US)',          sep: 15, oct: 30, nov: 40, crux: null, tranco: null, cc: null },
  { site: 'seller funnel 2 (US)',        sep: null, oct: null, nov: 33, crux: null, tranco: null, cc: null },
  { site: 'seller funnel 3 (KY)',        sep: null, oct: null, nov: 27, crux: null, tranco: null, cc: null },
  { site: 'lender funnel (US)',          sep: null, oct: null, nov: 8, crux: null, tranco: null, cc: null },
];
// What it shows: not in CrUX = at most ~360 sessions/month (8 sites, 8 to 355); top 50M = 400 to 1,700 (3 sites);
// top 5M = 6,100 (1 site). No calibration site sits in the top 10M or above, so those bands are extrapolated:
// fitting visits ~ rank^-1.07 through the 50M edge (~400) and the 5M site gives ~2,200 at rank 10M, ~4,700 at
// 5M, ~26,000 at 1M, ~55,000 at 500k, ~300,000 at 100k. Bands above 5M are therefore wider and labelled
// extrapolated. Re-check this table when more sites with known traffic are available.

/** Bands, lowest first. `crux` = the CrUX buckets that map to the band. */
export const BANDS = [
  { id: 0, label: 'under 500', low: 0, high: 500, crux: [null] },
  { id: 1, label: '500-2,000', low: 500, high: 2000, crux: [50_000_000] },
  { id: 2, label: '2,000-5,000', low: 2000, high: 5000, crux: [10_000_000], extrapolated: true },
  { id: 3, label: '5,000-25,000', low: 5000, high: 25000, crux: [5_000_000] },
  { id: 4, label: '25,000-50,000', low: 25000, high: 50000, crux: [1_000_000], extrapolated: true },
  { id: 5, label: '50,000-300,000', low: 50000, high: 300000, crux: [500_000, 100_000], extrapolated: true },
  { id: 6, label: '300,000+', low: 300000, high: null, crux: [50_000, 10_000, 5000, 1000], extrapolated: true },
];

const fmt = (n) => Number(n).toLocaleString('en-US');
const bandOfCrux = (bucket) => BANDS.find((b) => b.crux.includes(bucket ?? null)) || null;
/** Tranco rank -> band (Tranco mixes Chrome, DNS and link data, so it is a supporting signal only). */
export function bandOfTranco(rank) {
  if (!rank) return null;
  if (rank <= 100_000) return BANDS[6];
  if (rank <= 300_000) return BANDS[5];
  return BANDS[4];
}
const rangeLabel = (lo, hi) => (hi.high == null ? `${fmt(lo.low)}+` : lo.low === 0 ? `under ${fmt(hi.high)}` : `${fmt(lo.low)}-${fmt(hi.high)}`);

/**
 * Pure: estimated monthly visits band.
 * facts: { reachable, crux: cruxBucket() result | null, trancoRank, cc: ccDomainRank() result | null | undefined }
 * Returns { visitBand, visitBandLow, visitBandHigh, visitBandBasis, visitBandConfidence } (band null = unknown).
 */
export function visitBand(facts = {}) {
  const none = { visitBand: null, visitBandLow: null, visitBandHigh: null, visitBandBasis: null, visitBandConfidence: null };
  if (facts.reachable === false) return { ...none, visitBandBasis: 'site does not load' };
  const crux = facts.crux;
  const tr = bandOfTranco(facts.trancoRank);
  const out = (lo, hi, basis, confidence) => ({ visitBand: rangeLabel(lo, hi), visitBandLow: lo.low, visitBandHigh: hi.high, visitBandBasis: basis, visitBandConfidence: confidence });
  if (crux && crux.inCrux != null) {
    const b = bandOfCrux(crux.inCrux ? crux.bucket : null);
    if (!b) return none;
    const cruxText = crux.inCrux ? `Chrome UX Report ${crux.month || ''} ${crux.label} sites${crux.subdomain ? ` via its subdomain ${crux.origin} (portal / app use counts, not only the website)` : ''}`.replace(/\s+/g, ' ') : `not in the Chrome UX Report ${crux.month || ''} (below its public minimum of real Chrome visitors)`.replace(/\s+/g, ' ');
    if (tr && tr.id > b.id) {
      // Tranco says busier than real Chrome usage: show the whole range, low confidence.
      return out(b, tr, `${cruxText}; Tranco rank ${fmt(facts.trancoRank)} suggests more; range covers both`, 'low');
    }
    const extra = b.extrapolated ? ' (band extrapolated from our calibration)' : '';
    return out(b, b, `${cruxText}${extra}; calibrated on our own sites' real monthly sessions`, b.extrapolated || crux.subdomain ? 'low' : 'medium');
  }
  // No CrUX answer (lists not readable): Tranco, else the Common Crawl link rank, low confidence.
  if (tr) return out(tr, tr, `Tranco rank ${fmt(facts.trancoRank)} (CrUX not checked)`, 'low');
  const cc = facts.cc;
  if (cc && cc.linked !== false && cc.hcRank <= 10_000_000) return out(BANDS[2], BANDS[3], `Common Crawl link rank ${fmt(cc.hcRank)} (CrUX not checked; links are not visits)`, 'low');
  if (cc && cc.linked !== false) return out(BANDS[0], BANDS[1], `Common Crawl link rank ${fmt(cc.hcRank)} (CrUX not checked; links are not visits)`, 'low');
  if (cc === null || cc?.linked === false) return out(BANDS[0], BANDS[0], 'no site links to it in the Common Crawl web graph (CrUX not checked)', 'low');
  return none;
}
