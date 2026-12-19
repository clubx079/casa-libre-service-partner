// DNS checks of a sending domain: MX, SPF, DKIM, DMARC (public DNS, free). Cached 6 hours per domain in memory.
import dns from 'node:dns/promises';

const TTL = 6 * 3600e3;
const cache = new Map(); // domain -> { at, value }
export const DKIM_SELECTORS = ['google', 'default', 'selector1', 'selector2', 's1', 'k1'];
// Public resolvers with short timeouts: the system resolver can take 20 s+ per missing DKIM selector.
function realResolver() {
  const r = new dns.Resolver({ timeout: 2500, tries: 2 });
  try { r.setServers(['1.1.1.1', '8.8.8.8']); } catch { /* keep system servers */ }
  return { txt: (n) => r.resolveTxt(n), mx: (n) => r.resolveMx(n) };
}
let resolver = realResolver();
export const setDnsResolver = (r) => { resolver = r || realResolver(); cache.clear(); };

const txt = async (name) => { try { return (await resolver.txt(name)).map((parts) => parts.join('')); } catch { return []; } };

/** Judge the records (pure). */
export function judge({ mx = [], rootTxt = [], dmarcTxt = [], dkim = null }) {
  const spfs = rootTxt.filter((t) => /^v=spf1\b/i.test(t.trim()));
  let spf;
  if (spfs.length !== 1) spf = { ok: false, record: spfs.join(' | ') || null, note: spfs.length ? 'More than one SPF record (only one is allowed)' : 'No SPF record' };
  else {
    const r = spfs[0];
    const google = /include:_spf\.google\.com/i.test(r);
    const ending = /\s[~-]all\s*$/i.test(r);
    spf = { ok: google && ending, record: r, note: !google ? 'Google Workspace (include:_spf.google.com) is missing' : !ending ? 'Should end with ~all or -all' : 'Google Workspace included' };
  }
  const dm = dmarcTxt.find((t) => /^v=DMARC1\b/i.test(t.trim())) || null;
  const policy = dm ? (/;\s*p=(\w+)/i.exec(dm)?.[1] || null) : null;
  const dmarc = { ok: Boolean(dm && policy), record: dm, policy, note: dm ? `Policy ${policy || 'missing'}` : 'No DMARC record' };
  const mxOk = mx.length > 0;
  const mxOut = { ok: mxOk, records: mx.sort((a, b) => a.priority - b.priority).map((r) => `${r.priority} ${r.exchange}`), note: mxOk ? (mx.some((r) => /google|googlemail/i.test(r.exchange)) ? 'Google Workspace mail servers' : 'Mail servers found') : 'No MX records' };
  const dkimOut = dkim ? { ok: true, selector: dkim.selector, note: `DKIM key found (selector ${dkim.selector})` } : { ok: false, selector: null, note: `No DKIM key at the usual selectors (${DKIM_SELECTORS.join(', ')})` };
  return { mx: mxOut, spf, dkim: dkimOut, dmarc };
}

export async function checkDomain(domain, { force = false, now = Date.now() } = {}) {
  const d = String(domain || '').toLowerCase();
  const hit = cache.get(d);
  if (!force && hit && now - hit.at < TTL) return hit.value;
  const [mx, rootTxt, dmarcTxt] = await Promise.all([resolver.mx(d).catch(() => []), txt(d), txt(`_dmarc.${d}`)]);
  const found = await Promise.all(DKIM_SELECTORS.map(async (s) => ((await txt(`${s}._domainkey.${d}`)).some((t) => /v=DKIM1|k=rsa|p=/i.test(t)) ? s : null)));
  const sel = found.find(Boolean);
  const dkim = sel ? { selector: sel } : null;
  const checks = judge({ mx, rootTxt, dmarcTxt, dkim });
  const value = { domain: d, ok: checks.mx.ok && checks.spf.ok && checks.dkim.ok && checks.dmarc.ok, checkedAt: new Date(now).toISOString(), checks };
  cache.set(d, { at: now, value });
  return value;
}

/** Cached result only (no DNS call), or null. */
export const cachedDomain = (domain) => cache.get(String(domain || '').toLowerCase())?.value || null;
/** SPF + DKIM + DMARC all passing (what an inbox needs before it may send). */
export const authOk = (v) => Boolean(v?.checks?.spf?.ok && v?.checks?.dkim?.ok && v?.checks?.dmarc?.ok);
