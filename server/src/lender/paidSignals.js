// Paid data for good leads only (runs inside the rescore stage, after people + contacts, before the final grade).
// DataForSEO is bought here, not in the signals stage, and only when the lead passes the "good lead" rule
// (src/paid/gate.js) with its grade as it stands now. A fresh answer already on the lead (an earlier run or a
// re-enrich) is reused, never bought again. The grade itself does not use DataForSEO; the pitch and the marketing
// summary do, so the summary is rebuilt when new data arrives.
import { computeScore } from './score.js';
import { lookupDataForSeo, dataForSeoConfigured, dataForSeoEvidence } from './signals/dataforseo.js';
import { marketingSummary } from './signals/marketing.js';
import { trace, clearTrace, TOOLS } from './trace.js';
import { getPaidSettings, runEnrichesAll, runGoodRule } from '../paid/index.js';
import { dataForSeoGate } from '../paid/gate.js';
import { canStillBeGood } from '../paid/worth.js';

const DAY = 86400000;
const LAYER = 'DataForSEO (Google traffic, Google Ads, keywords)';

/**
 * Re-enrich: owner addresses already checked on a stored lead are saved as bought answers, so the contacts stage
 * does not pay MillionVerifier to hear the same answer again. Only clear answers (verified / catch_all / invalid).
 * Returns how many were saved.
 */
export async function seedPaidFromLeads(lenders = []) {
  const { paidCacheGet, paidCacheSet } = await import('../paid/index.js');
  let n = 0;
  for (const l of lenders) {
    const e = l?.contacts?.owner?.email;
    const addr = String(e?.value || '').toLowerCase();
    if (!addr.includes('@') || !['verified', 'catch_all', 'invalid'].includes(e.status)) continue;
    if (await paidCacheGet('millionverifier', addr, 30)) continue;
    await paidCacheSet('millionverifier', addr, { status: e.status, at: e.verifiedAt || new Date().toISOString(), from: 'stored lead' });
    n += 1;
  }
  return n;
}

/** opts: { lookup (tests), settings (tests), now } */
export async function addPaidSignals(lender, opts = {}) {
  clearTrace(lender, 'paid');
  const T = (result, detail, url = null) => trace(lender, { stage: 'paid', field: 'traffic', layer: LAYER, tool: TOOLS.fetch, result, detail, url });
  lender.signals = lender.signals || {};
  const have = lender.signals.dataforseo;
  const now = opts.now || Date.now();
  if (have?.ok && have.checkedAt && now - Date.parse(have.checkedAt) < 30 * DAY) {
    T('found', `${dataForSeoEvidence(have)} (kept from ${String(have.checkedAt).slice(0, 10)}, not bought again)`, 'https://app.dataforseo.com/');
    return lender;
  }
  if (!opts.lookup && !dataForSeoConfigured()) { T('skipped', 'DataForSEO not configured'); return lender; }
  const settings = opts.settings || (await getPaidSettings()).dataforseo;
  const score = computeScore(lender);
  // Daily schedule: everything else is known by now, so this is bought only for leads that are good.
  const rule = runGoodRule();
  const worth = rule ? canStillBeGood(lender, rule, 'final') : { ok: true };
  if (!worth.ok) { T('skipped', `not bought: can't be a good lead (${worth.reason})`); return lender; }
  const gate = dataForSeoGate(lender, score, settings, { all: !rule && runEnrichesAll() });
  if (!gate.ok) { T('skipped', `not bought: ${gate.reason}`); return lender; }
  const d = await (opts.lookup || lookupDataForSeo)(lender.domain);
  if (d?.ok) {
    lender.signals.dataforseo = d;
    try { lender.signals.marketing = marketingSummary(lender.signals); } catch { /* keep the old summary */ }
    T('found', `${dataForSeoEvidence(d)}${d.cached ? ' (from the saved answer, not bought again)' : ` (bought for grade ${score.grade}, ${score.points} points)`}`, 'https://app.dataforseo.com/');
  } else T(d?.skipped ? 'skipped' : 'failed', d?.skipped || d?.error || 'no answer');
  return lender;
}
