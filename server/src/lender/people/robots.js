// robots.txt check for the lender-site fetches of the people / contacts stages (home, team, contact pages,
// browser renders). Rules for "*" apply (our fetcher sends a browser user agent). A missing or unreadable
// robots.txt allows everything; a site that answers robots.txt with 401/403 is treated as "no robots" too
// (the page fetch itself then meets the refusal and is respected there).
import { fetchText } from '../signals/cache.js';
import { parseRobots, robotsAllows } from '../sources/fetch.js';

const memo = new Map(); // origin -> Promise<rules|null>

/** Rules for an origin (robots.txt cached on disk 14 days, shared with the signals stage). */
async function rulesFor(origin, opts = {}) {
  const key = `${origin}|${opts.fetch ? 'custom' : 'net'}`;
  if (!opts.fetch && memo.has(key)) return memo.get(key);
  const p = (async () => {
    // Real runs share the signals stage's cached robots.txt (and a 403 here never marks the host as refused).
    const r = opts.fetch
      ? await opts.fetch(`${origin}/robots.txt`, { ns: 'lender-site', minIntervalMs: 800, offline: opts.offline }).catch(() => null)
      : opts.offline || process.env.LENDER_OFFLINE === '1' ? null : await fetchText(`${origin}/robots.txt`, { ns: 'site', maxAgeDays: 14 }).catch(() => null);
    if (!r || r.status !== 200 || !r.body || /<html[\s>]/i.test(r.body.slice(0, 500))) return null;
    return parseRobots(r.body);
  })();
  if (!opts.fetch) { if (memo.size > 5000) memo.clear(); memo.set(key, p); }
  return p;
}

/** True when robots.txt lets us fetch this URL. Never throws. */
export async function robotsAllowed(url, opts = {}) {
  let u;
  try { u = new URL(url); } catch { return false; }
  try {
    const rules = await rulesFor(u.origin, opts);
    return !rules || robotsAllows(rules, `${u.pathname}${u.search}`);
  } catch { return true; }
}
