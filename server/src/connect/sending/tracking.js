// Per-domain tracking addresses (like Instantly's custom tracking domains).
//
// Every sending domain gets its own tracking address: track.<domain>. Setup: add the host to the Lead Gen service in
// AiroBase (Settings > Public networking > Custom domain) and add the two DNS records AiroBase shows (TXT
// _airostack-challenge.track + A track -> the server IP, DNS only); AiroBase then issues the HTTPS certificate. Open pixels and click links in an email use the tracking
// address of the domain the email is sent from, so the links in the mail match the sender's domain instead of
// pointing at lead-gen.apps.airosofts.com (spam filters dislike that mismatch).
//
// A tracking address is used only after a check proves it reaches THIS server: https://track.<domain>/t/ping must
// answer with this server's instance id. An inbox that tracks opens/clicks may not send while its domain's address
// fails the check (eligibility blocker), so mail never goes out with a broken or foreign tracking link.
//
// kv row connect:tracking:<ws> { domains: { 'example.com': { host, ok, checkedAt, verifiedAt, error } } }
import crypto from 'node:crypto';
import { kvGet, kvSet } from '../../kv.js';
import { config } from '../../config.js';

export const TRACK_SUB = 'track';
const RECHECK_MS = 10 * 60 * 1000; // a failing address is re-checked at most every 10 minutes (sender tick)
const OK_RECHECK_MS = 6 * 60 * 60 * 1000; // a working one every 6 hours
const key = (ws) => `connect:tracking:${ws}`;
const lower = (s) => String(s || '').trim().toLowerCase();

export const trackingHostFor = (domain) => `${TRACK_SUB}.${lower(domain)}`;
export const domainOfInbox = (email) => lower(email).split('@')[1] || '';

/** The address the DNS records point at (this server's public host). */
export function trackingTarget(env = process.env) {
  try { return new URL(env.LEADGEN_PUBLIC_URL || '').hostname || null; } catch { return null; }
}

/** Proves a tracking address reaches this server (and not some other site). Same value on every request. */
export function instanceId(secret = config.jwtSecret) {
  return crypto.createHash('sha256').update(`leadgen-tracking:${secret || 'none'}`).digest('hex').slice(0, 24);
}

/** Is this request for a tracking address? (track.<something>) */
export const isTrackingHost = (host) => lower(host).startsWith(`${TRACK_SUB}.`);

export async function getTracking(ws) {
  const v = (await kvGet(key(ws))) || {};
  return { domains: v.domains || {} };
}

/** Public view of one domain's tracking address, with the DNS record to add. */
export function trackingView(domain, row = null, env = process.env) {
  const host = trackingHostFor(domain);
  return {
    domain: lower(domain), host, ok: Boolean(row?.ok), checkedAt: row?.checkedAt || null, verifiedAt: row?.verifiedAt || null, error: row?.ok ? null : (row?.error || null),
    dns: { type: 'A', name: TRACK_SUB, value: 'the IP AiroBase shows', proxy: 'DNS only (grey cloud)', setup: `In AiroBase: Lead Gen > Settings > Custom domain > ${host}, then add the 2 DNS records it shows (TXT + A, DNS only).` },
  };
}

/** Check one tracking address: GET https://track.<domain>/t/ping must return this server's instance id. */
export async function checkTrackingHost(domain, { fetchImpl = fetch, timeoutMs = 8000, id = instanceId() } = {}) {
  const host = trackingHostFor(domain);
  try {
    const r = await fetchImpl(`https://${host}/t/ping`, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
    if (!r.ok) return { ok: false, error: `https://${host} answered ${r.status}. Add ${host} in AiroBase: Lead Gen > Settings > Custom domain.` };
    const b = await r.json().catch(() => null);
    if (b?.id !== id) return { ok: false, error: `https://${host} answers, but not from this Lead Gen server. Use the A record AiroBase shows for ${host}.` };
    return { ok: true, error: null };
  } catch (e) {
    const m = String(e?.cause?.code || e?.code || e?.message || e);
    if (/ENOTFOUND|EAI_AGAIN/i.test(m)) return { ok: false, error: `No DNS record for ${host} yet. Add ${host} in AiroBase (Lead Gen > Settings > Custom domain) and the 2 DNS records it shows (TXT + A, DNS only).` };
    if (/CERT|SSL|TLS|self.signed|altname/i.test(m)) return { ok: false, error: `${host} has no valid HTTPS certificate yet. Add ${host} in AiroBase (Lead Gen > Settings > Custom domain); it issues the certificate once the DNS records resolve.` };
    if (/abort|timeout/i.test(m)) return { ok: false, error: `${host} did not answer in time.` };
    return { ok: false, error: `${host} could not be reached (${m.slice(0, 120)}).` };
  }
}

/**
 * Check the tracking addresses of these domains and store the results. Without `force`, a domain is skipped while
 * its last result is recent (failing: 10 minutes, working: 6 hours). Returns { domains: { d: row } }.
 */
export async function verifyTracking(ws, domains, { force = false, fetchImpl = fetch, now = Date.now(), by = null } = {}) {
  const cur = await getTracking(ws);
  let changed = false;
  for (const d of [...new Set(domains.map(lower).filter(Boolean))]) {
    const row = cur.domains[d];
    const age = row?.checkedAt ? now - Date.parse(row.checkedAt) : Infinity;
    if (!force && age < (row?.ok ? OK_RECHECK_MS : RECHECK_MS)) continue;
    const res = await checkTrackingHost(d, { fetchImpl });
    const at = new Date(now).toISOString();
    cur.domains[d] = { host: trackingHostFor(d), ok: res.ok, checkedAt: at, verifiedAt: res.ok ? at : (row?.ok ? row.verifiedAt : null), error: res.error };
    if (res.ok !== Boolean(row?.ok)) console.log(`tracking: ${trackingHostFor(d)} ${res.ok ? 'works' : `fails: ${res.error}`}`);
    changed = true;
  }
  if (changed) await kvSet(key(ws), { domains: cur.domains, updatedAt: new Date(now).toISOString() }, by);
  return cur;
}

/** Tracking base URL for an inbox (https://track.<domain>), or null while that address is not working. */
export function trackingBase(state, inbox) {
  const d = domainOfInbox(inbox);
  return state?.domains?.[d]?.ok ? `https://${trackingHostFor(d)}` : null;
}

/** Does this inbox's settings ask for tracking? */
export const wantsTracking = (set) => Boolean(set?.trackOpens || set?.trackClicks);

/** Rates in percent (one decimal) from campaign stats; delivered mail is the base. */
export function rates(s = {}) {
  const base = s.delivered || 0;
  const pct = (n) => (base ? Math.round(((n || 0) / base) * 1000) / 10 : null);
  return { openRate: pct(s.opened), clickRate: pct(s.clicked), replyRate: pct(s.replied), bounceRate: s.sent ? Math.round(((s.bounced || 0) / s.sent) * 1000) / 10 : null };
}
