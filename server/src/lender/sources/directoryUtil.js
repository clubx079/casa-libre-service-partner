// Small helpers shared by the directory sources: XML sitemaps and listed-website cleanup.

const decode = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").trim();

/** <urlset>/<sitemapindex> XML -> [{ url, lastmod }] (image <loc>s skipped). */
export function parseSitemap(xml) {
  const out = [];
  const re = /<(?:url|sitemap)>([\s\S]*?)<\/(?:url|sitemap)>/g;
  let m;
  while ((m = re.exec(String(xml || '')))) {
    const block = m[1].replace(/<image:image>[\s\S]*?<\/image:image>/g, '');
    const loc = (block.match(/<loc>([\s\S]*?)<\/loc>/) || [])[1];
    if (!loc) continue;
    const lastmod = (block.match(/<lastmod>([\s\S]*?)<\/lastmod>/) || [])[1];
    out.push({ url: decode(loc), lastmod: lastmod ? decode(lastmod) : null });
  }
  return out;
}

// Links a directory shows that are never the lender's own site.
const NOT_A_SITE = /(^|\.)(facebook|instagram|linkedin|twitter|x|youtube|tiktok|google|goo|bit|backflip|calendly|hardmoneyhome|lenderly|privatelenderlink|biggerpockets|linktr)\.[a-z.]+$/i;

/** A listed website without tracking parameters; null when it is not a lender's own site. */
export function cleanWebsite(href) {
  if (!href) return null;
  let s = String(href).trim();
  if (/^\/\//.test(s)) s = 'https:' + s;
  if (!/^https?:\/\//i.test(s)) {
    if (!/^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/|$)/i.test(s)) return null;
    s = 'http://' + s;
  }
  try {
    const u = new URL(s);
    if (!u.hostname.includes('.') || NOT_A_SITE.test(u.hostname.replace(/^www\./, ''))) return null;
    for (const k of [...u.searchParams.keys()]) if (/^(utm_|gclid|fbclid)/i.test(k)) u.searchParams.delete(k);
    return u.toString();
  } catch { return null; }
}

/** Address pieces -> { address, city, state, zip } ("2929 Expressway Dr, Islandia, NY 11788"). */
export function hqFrom({ street, city, state, zip }) {
  const c = city ? String(city).replace(/\s+/g, ' ').trim() : null;
  const st = state ? String(state).trim().toUpperCase() : null;
  const z = zip ? String(zip).trim() : null;
  const address = [street && String(street).replace(/\s+/g, ' ').trim(), c, [st, z].filter(Boolean).join(' ')].filter(Boolean).join(', ') || null;
  return { address, city: c || null, state: /^[A-Z]{2}$/.test(st || '') ? st : null, zip: z || null };
}
