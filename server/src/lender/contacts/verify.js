// Email verification chain: MillionVerifier API (when a key exists) -> SMTP RCPT probe (when outbound port 25
// works from this machine; the probe stops at RCPT TO and never sends DATA) -> nothing (caller keeps 'guess').
// Status words are ENGINE.md's: verified | catch_all | invalid | unknown.
import net from 'node:net';
import { verifyEmails } from '../../verify.js';
import { config } from '../../config.js';
import { cacheGet, cacheSet, rateLimit } from '../people/cache.js';
import { allowSpend, getPaidSettings, paidCacheGet, paidCacheSet, recordSpend } from '../../paid/index.js';

const DAY = 86400000;

// ---------- MillionVerifier (single verify API v3) ----------
// GET https://api.millionverifier.com/api/v3/?api=KEY&email=EMAIL&timeout=10
// -> { email, quality, result: ok|catch_all|unknown|disposable|invalid|error, resultcode, subresult, role, free, credits, error }

const MV_MAP = { ok: 'verified', catch_all: 'catch_all', unknown: 'unknown', invalid: 'invalid', disposable: 'invalid' };
export const mvUsage = { calls: 0, cached: 0 };

export function mapMillionVerifier(data) {
  if (!data || data.error) return 'unknown';
  return MV_MAP[String(data.result || '').toLowerCase()] || 'unknown';
}

/**
 * Verify one address with MillionVerifier. Returns 'unknown' without a key or over a limit (never throws).
 * Answers are kept 30 days in the Lead Finder DB ("unknown" 1 day, so a flaky answer is retried tomorrow, not
 * on every run); daily / monthly check limits come from the admin Paid APIs page (src/paid).
 */
export async function millionVerify(email, opts = {}) {
  const key = opts.apiKey ?? process.env.MILLIONVERIFIER_API_KEY;
  if (!key) return 'unknown';
  const addr = String(email).toLowerCase();
  const saved = await paidCacheGet('millionverifier', addr, 30);
  if (saved?.status && (saved.status !== 'unknown' || Date.now() - Date.parse(saved.at || 0) < DAY)) { mvUsage.cached += 1; return saved.status; }
  const old = cacheGet('mv', email, 30);
  if (old) { mvUsage.cached += 1; return old; }
  if (!(await allowSpend('millionverifier', 1)).ok) return 'unknown';
  const doFetch = opts.fetchImpl || fetch;
  try {
    await rateLimit('api.millionverifier.com', 250);
    const url = `https://api.millionverifier.com/api/v3/?api=${encodeURIComponent(key)}&email=${encodeURIComponent(email)}&timeout=10`;
    const res = await doFetch(url, { signal: AbortSignal.timeout(20000) });
    recordSpend('millionverifier', { calls: 1 });
    if (!res.ok) return 'unknown';
    const status = mapMillionVerifier(await res.json());
    mvUsage.calls += 1;
    if (status !== 'unknown') cacheSet('mv', email, status);
    await paidCacheSet('millionverifier', addr, { status, at: new Date().toISOString() });
    // A catch-all domain answers "catch_all" for every address: remember the domain so no more checks are spent on it.
    if (status === 'catch_all' && addr.includes('@')) await paidCacheSet('mv-domain', addr.split('@')[1], { status, at: new Date().toISOString() });
    return status;
  } catch {
    return 'unknown';
  }
}

/** A domain MillionVerifier already showed is catch-all (kept 30 days). */
export async function knownCatchAll(domain) {
  if (!domain) return false;
  const d = await paidCacheGet('mv-domain', String(domain).toLowerCase(), 30);
  return d?.status === 'catch_all';
}

// ---------- SMTP ----------

let port25 = null;

/** Can this machine open outbound TCP 25? Checked once per process (and cached on disk for a day). */
export async function port25Open() {
  if (port25 !== null) return port25;
  if (process.env.LENDER_SMTP === 'off' || !config.smtpVerify) { port25 = false; return port25; }
  const saved = cacheGet('smtp-port25', 'gmail', 1);
  if (saved != null) { port25 = saved; return port25; }
  port25 = await new Promise((resolve) => {
    const s = net.connect(25, 'gmail-smtp-in.l.google.com');
    s.setTimeout(7000, () => { s.destroy(); resolve(false); });
    s.on('data', (d) => { s.destroy(); resolve(/^220/.test(String(d))); });
    s.on('error', () => resolve(false));
  });
  cacheSet('smtp-port25', 'gmail', port25);
  return port25;
}

const SMTP_MAP = { valid: 'verified', 'catch-all': 'catch_all', invalid: 'invalid', 'no-mx': 'invalid', unknown: 'unknown' };

/** RCPT-probe several addresses of one domain in one session. Returns { email: status }. */
export async function smtpVerify(domain, emails) {
  const out = Object.fromEntries(emails.map((e) => [e, 'unknown']));
  if (!emails.length || !(await port25Open())) return out;
  const key = `${domain}|${[...emails].sort().join(',')}`;
  const hit = cacheGet('smtp-verify', key, 14);
  if (hit) return hit;
  const raw = await verifyEmails(domain, emails).catch(() => ({}));
  for (const e of emails) out[e] = SMTP_MAP[raw[e]] || 'unknown';
  if (Object.values(out).some((s) => s !== 'unknown')) cacheSet('smtp-verify', key, out);
  return out;
}

/**
 * Verify candidate addresses (same domain) in order. Stops at the first verified address.
 * opts: { mv: fn(email)->status, smtp: fn(domain, emails)->{email:status}, maxMv }
 * Returns { statuses: { email: status }, method: 'millionverifier'|'smtp'|null }
 */
export async function verifyCandidates(domain, emails, opts = {}) {
  const statuses = Object.fromEntries(emails.map((e) => [e, 'unknown']));
  if (!emails.length) return { statuses, method: null };
  const hasMv = !opts.noMv && (opts.mv ? true : Boolean(process.env.MILLIONVERIFIER_API_KEY));
  if (hasMv) {
    const mv = opts.mv || millionVerify;
    // Known catch-all domain: every address there answers "catch_all", so no credit is spent to hear it again.
    if (!opts.mv && (await knownCatchAll(domain || String(emails[0]).split('@')[1]))) {
      statuses[emails[0]] = 'catch_all';
      return { statuses, method: 'millionverifier', reused: 'catch-all domain' };
    }
    const max = opts.maxMv ?? (opts.mv ? 3 : (await getPaidSettings()).millionverifier?.maxPerLead ?? 3);
    for (const e of emails.slice(0, max)) {
      statuses[e] = await mv(e);
      if (statuses[e] === 'verified' || statuses[e] === 'catch_all') break;
    }
    return { statuses, method: 'millionverifier' };
  }
  const smtp = opts.smtp || smtpVerify;
  const canSmtp = opts.smtp ? true : await port25Open();
  if (canSmtp && domain) {
    // Controls = addresses the lender publishes itself. If the server "rejects" those too, its answers
    // say nothing about mailboxes (anti-harvesting or a stale page), so rejections become 'unknown'.
    const controls = (opts.controls || []).filter((c) => !emails.includes(c)).slice(0, 2);
    const res = await smtp(domain, [...emails.slice(0, 8), ...controls]);
    for (const e of emails) if (res[e]) statuses[e] = res[e];
    const unreliable = controls.some((c) => res[c] === 'invalid');
    if (unreliable) for (const e of emails) if (statuses[e] === 'invalid') statuses[e] = 'unknown';
    return { statuses, method: 'smtp', unreliable, controls: Object.fromEntries(controls.map((c) => [c, res[c] || 'unknown'])) };
  }
  return { statuses, method: null };
}
