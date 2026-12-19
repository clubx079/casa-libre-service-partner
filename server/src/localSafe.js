// LOCAL_SAFE=1: a copy of Lead Gen on a developer PC that reads the REAL Lead Finder DB and Instantly but must never
// change what the live server does or spend money. Blocked at the source:
//   - the daily lead schedule (no tick, no Run now / Stop), every run / re-enrich / Grok discovery job
//   - paid APIs (Claude, DataForSEO, MillionVerifier, Grok/xAI): their keys are removed from the environment, the
//     spend gate refuses, and the network guard below refuses their hosts
//   - writes to Instantly (only reads and the two read-only POSTs warm-up analytics / vitals pass)
//   - sending mail (mailer + the sending tick)
//   - start-up writes that touch live state (marking running jobs interrupted, seeding admin / workspace)
//   - edits of settings the live server uses (daily schedule settings, paid budgets)
// Reading the DB and Instantly stays allowed.

export const localSafe = (env = process.env) => String(env.LOCAL_SAFE || '').trim() === '1';

export class LocalSafeError extends Error {
  constructor(what) {
    super(`Blocked on this local copy (LOCAL_SAFE=1): ${what}. The live Lead Gen server does this, not a local copy.`);
    this.status = 403;
    this.code = 'local_safe';
  }
}

/** Throw when LOCAL_SAFE is on. */
export function assertNotLocalSafe(what, env = process.env) {
  if (localSafe(env)) throw new LocalSafeError(what);
}

const PAID_HOSTS = [/(^|\.)anthropic\.com$/i, /(^|\.)dataforseo\.com$/i, /(^|\.)millionverifier\.com$/i, /(^|\.)x\.ai$/i, /(^|\.)grok\.com$/i, /(^|\.)resend\.com$/i];
const PAID_ENV = ['ANTHROPIC_API_KEY', 'DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD', 'MILLIONVERIFIER_API_KEY', 'XAI_API_KEY', 'GROK_API_KEY', 'GROK_BOT_URL', 'GROK_BOT_TOKEN', 'SERPER_API_KEY', 'BRAVE_API_KEY', 'GOOGLE_PLACES_API_KEY', 'APPLE_TESTER_KEY', 'APP_STORE_CONNECT_KEY'];
// Instantly POSTs that only read.
const INSTANTLY_READ_POSTS = new Set(['/api/v2/accounts/warmup-analytics', '/api/v2/accounts/test/vitals']);

/** Is this outgoing request allowed on a LOCAL_SAFE copy? Returns null (ok) or the reason. Pure. */
export function blockedRequest(url, method = 'GET') {
  let u;
  try { u = new URL(String(url)); } catch { return null; }
  const m = String(method || 'GET').toUpperCase();
  if (PAID_HOSTS.some((re) => re.test(u.hostname))) return `paid API ${u.hostname}`;
  if (/(^|\.)instantly\.ai$/i.test(u.hostname) && m !== 'GET' && !(m === 'POST' && INSTANTLY_READ_POSTS.has(u.pathname))) return `Instantly write ${m} ${u.pathname}`;
  return null;
}

let installed = false;
/** Turn the guard on for this process (index.js calls it when LOCAL_SAFE=1). */
export function installLocalSafe(env = process.env) {
  if (!localSafe(env) || installed) return false;
  installed = true;
  for (const k of PAID_ENV) delete env[k];
  env.LEAD_SCHEDULER = 'off';
  env.FREE_SEARCH = 'false';
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' || input instanceof URL ? String(input) : input?.url;
    const method = init?.method || (typeof input === 'object' && input?.method) || 'GET';
    const why = blockedRequest(url, method);
    if (why) throw new LocalSafeError(why);
    return real(input, init);
  };
  return true;
}
