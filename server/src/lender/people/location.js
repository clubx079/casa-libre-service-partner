// Where the lender really is (state / city / ZIP), for the state-register lookup when discovery left
// lender.hq empty. Order: lender.hq -> Google Business Profile address (signals stage) -> AAPL listing address
// -> "City, ST 12345" addresses on the lender's own pages (most frequent state). Never writes lender.hq;
// the result is kept in lender.hqFound = { address, city, state, zip, source, url }.

const STATES = 'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' ');
const STATE_SET = new Set(STATES);

/** Parse a US one-line address "100 Biscayne Blvd Suite 1210, Miami, FL 33132, United States". */
export function parseUsAddress(address) {
  const a = String(address || '').replace(/\s+/g, ' ').trim();
  if (!a) return null;
  // ", City, ST 12345" (optionally followed by ", United States" / ", USA").
  const m = a.match(/(?:^|,)\s*([A-Za-z][A-Za-z .'-]{1,40}),\s*([A-Z]{2})\.?\s+(\d{5})(?:-\d{4})?\b/);
  if (m && STATE_SET.has(m[2])) return { address: a.replace(/,\s*(United States|USA|US)\.?$/i, ''), city: m[1].trim(), state: m[2], zip: m[3] };
  const s = a.match(/,\s*([A-Z]{2})\s*(\d{5})?(?:,|$)/);
  if (s && STATE_SET.has(s[1])) return { address: a, city: null, state: s[1], zip: s[2] || null };
  return null;
}

const CITY_STATE_ZIP = /\b([A-Z][a-zA-Z.'-]+(?:\s[A-Z][a-zA-Z.'-]+){0,2}),?\s+([A-Z]{2})\.?,?\s+(\d{5})(?:-\d{4})?\b/g;

/** Most frequent "City, ST 12345" on the site pages (home/contact first). */
export function siteAddress(pages = []) {
  const votes = new Map();
  for (const p of pages) {
    const weight = p.kind === 'contact' ? 3 : p.kind === 'home' ? 2 : 1;
    for (const m of String(p.text || '').matchAll(CITY_STATE_ZIP)) {
      if (!STATE_SET.has(m[2])) continue;
      const city = m[1].replace(/^(Suite|Ste|Floor|Unit)\b.*$/i, '').trim();
      if (!city || /^(Suite|Ste|Unit|Floor|Street|Avenue|Road|Blvd|Drive)$/i.test(city)) continue;
      const key = `${city}|${m[2]}|${m[3]}`;
      const v = votes.get(key) || { city, state: m[2], zip: m[3], n: 0, url: p.url };
      v.n += weight;
      votes.set(key, v);
    }
  }
  const best = [...votes.values()].sort((a, b) => b.n - a.n)[0];
  return best ? { address: null, city: best.city, state: best.state, zip: best.zip, url: best.url } : null;
}

/**
 * The lender's location from what earlier stages and the site say.
 * ctx: { site (loadLenderSite result), aapl (parseAaplListing result) }
 * Returns { address, city, state, zip, source, url } | null
 */
export function lenderLocation(lender, ctx = {}) {
  const hq = lender.hq || {};
  if (hq.state && STATE_SET.has(String(hq.state).toUpperCase())) {
    return { address: hq.address || null, city: hq.city || null, state: String(hq.state).toUpperCase(), zip: parseUsAddress(hq.address)?.zip || null, source: 'hq', url: null };
  }
  const gbp = lender.signals?.gbp;
  const g = parseUsAddress(gbp?.address);
  if (g) return { ...g, source: 'google_business_profile', url: gbp.url || null };
  const a = ctx.aapl;
  if (a?.state && STATE_SET.has(a.state)) return { address: a.street ? [a.street, a.city, `${a.state} ${a.zip || ''}`.trim()].filter(Boolean).join(', ') : null, city: a.city || null, state: a.state, zip: a.zip || null, source: 'aapl', url: a.url || null };
  const s = siteAddress(ctx.site?.all || []);
  if (s) return { ...s, source: 'website' };
  return null;
}
