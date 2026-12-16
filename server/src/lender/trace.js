// Research trail: for every lead and every data point, each layer the engine tried, in order, the tool it used and
// what happened (found / confirmed / none / failed / blocked / skipped / rejected), with the source URL.
// Stored on the lender record as lender.trace = [event, ...]; shown in the lead detail ("How we found this").
//
//   import { trace, clearTrace } from '../trace.js';
//   clearTrace(lender, 'people');                  // at the start of a stage run (re-runs replace their old events)
//   trace(lender, { stage: 'people', field: 'owner', layer: 'BBB profile', tool: TOOLS.fetch,
//                   result: 'found', detail: 'Alan Lane, CEO', url: 'https://www.bbb.org/...' });
//
// Rules: one event per layer per field; "none" when the layer ran and found nothing; "failed" on errors/timeouts;
// "blocked" when the site refused us (CAPTCHA, 403); "skipped" with the reason when a layer did not run;
// "rejected" when a value was found but thrown away (wrong person, guess, other domain) - say why in detail.
// Never put secrets or keys in detail.

/** Data points the trail covers (field keys) and their labels. */
export const TRACE_FIELDS = {
  website: 'Website',
  type: 'Lender type (direct lender?)',
  hq: 'Location (HQ)',
  activity: 'Loan activity',
  owner: 'Owner / decision maker',
  owner_linkedin: 'Owner LinkedIn',
  owner_email: 'Owner email',
  owner_phone: 'Owner phone',
  business_email: 'Business email',
  business_phone: 'Business phone',
  company_linkedin: 'Company LinkedIn',
  socials: 'Social profiles',
  google_ads: 'Google Ads',
  google_profile: 'Google profile (reviews)',
  traffic: 'Website traffic',
  marketing: 'Website / marketing quality',
  grade: 'Fit level and why they fit',
  blocked: 'Kept or blocked',
};

/** Tool names (use these so the UI groups them the same way). */
export const TOOLS = {
  fetch: 'HTTP fetch (cached)',
  browser: 'Headless Chromium (Playwright)',
  search: 'Free web search helper',
  claude: 'Claude (Haiku)',
  grok: 'Grok bot',
  smtp: 'SMTP mailbox check (RCPT, no email sent)',
  millionverifier: 'MillionVerifier',
  dns: 'DNS (MX) lookup',
  sec: 'SEC EDGAR',
  wayback: 'Internet Archive (Wayback Machine)',
  rules: 'Engine rules (no network)',
};

export const TRACE_RESULTS = ['found', 'confirmed', 'none', 'failed', 'blocked', 'skipped', 'rejected'];

const MAX_EVENTS = 600;
const clip = (s, n) => (s == null ? null : String(s).replace(/\s+/g, ' ').trim().slice(0, n) || null);

/** Record one layer's outcome for one data point. Never throws. */
export function trace(lender, { stage, field, layer, tool = null, result, detail = null, url = null } = {}) {
  try {
    if (!lender || !field || !layer) return;
    const list = Array.isArray(lender.trace) ? lender.trace : (lender.trace = []);
    list.push({
      stage: stage || null,
      field,
      layer: clip(layer, 80),
      tool: clip(tool, 60),
      result: TRACE_RESULTS.includes(result) ? result : 'none',
      detail: clip(detail, 300),
      url: url ? String(url).slice(0, 500) : null,
      at: new Date().toISOString(),
    });
    if (list.length > MAX_EVENTS) list.splice(0, list.length - MAX_EVENTS);
  } catch { /* the trail must never break a run */ }
}

/** Drop a stage's old events before the stage runs again. */
export function clearTrace(lender, stage) {
  if (lender && Array.isArray(lender.trace)) lender.trace = lender.trace.filter((e) => e.stage !== stage);
}

/** Events for one field, in the order they happened. */
export const traceFor = (lender, field) => (Array.isArray(lender?.trace) ? lender.trace.filter((e) => e.field === field) : []);
