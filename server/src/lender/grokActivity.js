// Dated lending activity the Grok bot found on public pages / X ("Just funded $450k fix & flip in Tampa"), kept on the
// lender record as lender.grokActivity = [{ date, text, url, runId, foundAt, matchedBy }], newest first.
// It is evidence of recent activity only: it never changes lender.activity (recorded loan counts) or any other value.
// Research trail: one event per entry, stage 'grok_activity' (rebuilt from the list, so re-syncs never duplicate them).
import { trace, clearTrace, TOOLS } from './trace.js';

export const ACTIVITY_STAGE = 'grok_activity';
export const ACTIVITY_LAYER = 'Grok bot discovery (X / web posts)';
export const MAX_ACTIVITY = 30;

const key = (e) => `${String(e?.url || '').toLowerCase().replace(/[?#].*$/, '').replace(/\/+$/, '')}|${e?.date || ''}`;

/** Merge entries into lender.grokActivity (dedupe by url + date, newest first, capped). Returns how many were new. */
export function mergeGrokActivity(lender, entries = []) {
  if (!lender || !Array.isArray(entries)) return 0;
  const list = Array.isArray(lender.grokActivity) ? lender.grokActivity.filter((e) => e && e.url) : [];
  const seen = new Set(list.map(key));
  let added = 0;
  for (const e of entries) {
    if (!e?.url || seen.has(key(e))) continue;
    seen.add(key(e));
    list.push({ date: e.date || null, text: e.text || null, url: e.url, runId: e.runId || null, foundAt: e.foundAt || null, matchedBy: e.matchedBy || null });
    added += 1;
  }
  list.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  lender.grokActivity = list.slice(0, MAX_ACTIVITY);
  traceGrokActivity(lender);
  return added;
}

/** Rebuild the research-trail events for lender.grokActivity (one 'found' event per entry). */
export function traceGrokActivity(lender) {
  if (!lender) return;
  clearTrace(lender, ACTIVITY_STAGE);
  for (const e of lender.grokActivity || []) {
    const how = [e.runId ? `run ${String(e.runId).slice(0, 8)}` : null, e.matchedBy ? `matched to this lead by ${e.matchedBy}` : null].filter(Boolean).join(', ');
    trace(lender, {
      stage: ACTIVITY_STAGE, field: 'activity', layer: ACTIVITY_LAYER, tool: TOOLS.grok, result: 'found',
      detail: `${e.date || 'undated'}: "${e.text || ''}"${how ? ` (${how})` : ''}`, url: e.url,
    });
  }
}

/**
 * Keep activity that only lives in the Lead Finder DB when a run's lenders are synced again (the run's state.json
 * does not have it). stored = the DB row's data.grokActivity. Mutates data.
 */
export function carryGrokActivity(data, stored) {
  if (!data || !Array.isArray(stored) || !stored.length) return 0;
  return mergeGrokActivity(data, stored);
}
