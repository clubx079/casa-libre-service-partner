// Deeper read of the lender's own site through its sitemap: the owner's bio page (/team/alan-lane), staff and
// contact pages the home-page menu does not link, and vCards. Same site only, a handful of pages, cached and
// rate-limited like every other site fetch. Pages that a bot wall answers are skipped, never worked around.
import { cachedFetch } from '../people/cache.js';
import { pageText } from '../../extract.js';
import { nameParts, normToken } from '../people/names.js';

const BLOCK_PAGE = /your access to this site has been limited|attention required! \| cloudflare|<title>\s*just a moment|access denied|request unsuccessful\. incapsula|checking your browser before accessing|sucuri website firewall|are you a robot/i;
const PEOPLE_PATH = /\b(team|our-team|staff|leadership|management|people|bios?|founders?|principals?|partners|executives?|meet|who-we-are|about|about-us|contact|contact-us|our-story|company|nosotros|quienes-somos|sobre-nosotros|equipo|nuestro-equipo|empresa|contacto|contactenos|historia|quem-somos|equipe|contato|fundadores?|directorio)\b/i;
const SKIP_PATH = /\b(blog|news|posts?|category|tag|author|wp-content|feed|privacy|terms|login|portal|cart|shop|careers?|jobs|events?|webinars?|glossary|calculators?|noticias|categoria|etiqueta|propiedades|inmuebles|productos?|tienda)\b|\.(jpe?g|png|gif|webp|svg|zip|docx?|xlsx?|mp4|mp3)$/i;
// Sub-sitemaps worth reading (pages, team/staff post types); posts, tags, products and media are not.
const SKIP_SUBMAP = /post_tag|category|author|product|attachment|media|image|video|news|blog|article|post-sitemap|posts-post|portfolio|project|testimonial|faq|event|location|listing/i;
const subRank = (u) => (/team|staff|people|member|employee|agent|leader/i.test(u) ? 0 : /page/i.test(u) ? 1 : 2);

const locs = (xml) => [...String(xml || '').matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\s\]]+)\s*(?:\]\]>)?\s*<\/loc>/gi)].map((m) => m[1].replace(/&amp;/g, '&'));
const sameSite = (a, b) => a.replace(/^www\./, '') === b.replace(/^www\./, '');

/**
 * Page URLs listed in the site's sitemap (sitemap.xml, sitemap_index.xml, wp-sitemap.xml and the page / team
 * sub-sitemaps they point to). opts: { fetch, offline, maxSitemaps }.
 * Returns { urls: [url], status: 'ok'|'none'|'blocked'|'failed', sitemaps: [url] }
 */
export async function sitemapUrls(baseUrl, opts = {}) {
  const fetcher = opts.fetch || cachedFetch;
  let base;
  try { base = new URL(baseUrl); } catch { return { urls: [], status: 'failed', sitemaps: [] }; }
  const queue = ['/sitemap.xml', '/sitemap_index.xml', '/wp-sitemap.xml'].map((p) => new URL(p, base).toString());
  const seen = new Set(); const urls = []; const read = [];
  let blocked = false; let failed = false;
  while (queue.length && seen.size < (opts.maxSitemaps ?? 6)) {
    const u = queue.shift();
    if (seen.has(u)) continue;
    seen.add(u);
    const r = await fetcher(u, { ns: 'lender-site', minIntervalMs: 800, offline: opts.offline });
    if (r.error === 'refused' || r.status === 403 || r.status === 429) { blocked = true; break; }
    if (r.status === 0 && r.error && r.error !== 'offline') failed = true;
    if (r.status !== 200 || !/<(urlset|sitemapindex)\b/i.test(r.body || '')) continue;
    read.push(r.url || u);
    const subs = [];
    for (const l of locs(r.body)) {
      let lu;
      try { lu = new URL(l, base); } catch { continue; }
      if (!sameSite(lu.hostname, base.hostname)) continue;
      if (/\.xml(\.gz)?$/i.test(lu.pathname)) { if (!SKIP_SUBMAP.test(lu.pathname) && !seen.has(lu.toString()) && !subs.includes(lu.toString())) subs.push(lu.toString()); } else if (!urls.includes(lu.toString())) urls.push(lu.toString());
    }
    // Sub-sitemaps first (team/staff ones before pages), then any root name not tried yet.
    queue.unshift(...subs.sort((a, b) => subRank(a) - subRank(b)));
    // A sitemap index lists sub-sitemaps first; once page URLs are in, the other root names add nothing.
    if (urls.length && !queue.some((q) => !/\/(sitemap|sitemap_index|wp-sitemap)\.xml$/i.test(new URL(q).pathname))) break;
  }
  return { urls, status: blocked ? 'blocked' : urls.length ? 'ok' : failed ? 'failed' : 'none', sitemaps: read };
}

/**
 * Pick the sitemap pages worth reading for contacts, best first: a page whose slug carries the owner's name
 * (their bio), then team / staff / contact / about pages. Already loaded pages are left out. Exported for tests.
 */
export function pickContactPages(urls, person, loadedUrls = [], max = 4) {
  const norm = (u) => String(u).replace(/[#?].*$/, '').replace(/\/$/, '').toLowerCase();
  const loaded = new Set(loadedUrls.map(norm));
  const { first, last } = person ? nameParts(person.name) : { first: '', last: '' };
  const f = normToken(first); const l = normToken(last);
  const scored = [];
  for (const u of urls || []) {
    if (loaded.has(norm(u))) continue;
    let path;
    try { path = new URL(u).pathname.toLowerCase(); } catch { continue; }
    if (path === '/' || SKIP_PATH.test(path)) continue;
    const slug = normToken(path);
    let score = 0;
    if (/\.vcf$/i.test(path)) score = l && slug.includes(l) ? 100 : 40;
    else if (l && l.length >= 3 && slug.includes(l)) score = 90 + (f && slug.includes(f) ? 5 : 0);
    else if (PEOPLE_PATH.test(path.replace(/[_/]+/g, ' '))) score = 50 - path.split('/').filter(Boolean).length;
    if (score) scored.push({ u, score });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, max).map((x) => x.u);
}

/**
 * Load the extra pages. Returns { pages: [{ url, html, text, kind:'sitemap' }], vcards: [url], status, detail, tried: [url] }
 */
export async function loadSitemapPages(lender, site, person, opts = {}) {
  const fetcher = opts.fetch || cachedFetch;
  const start = site?.home?.url || lender.website || (lender.domain ? `https://${lender.domain}/` : null);
  if (!start) return { pages: [], vcards: [], status: 'skipped', detail: 'no website', tried: [] };
  const sm = await sitemapUrls(start, opts);
  if (sm.status === 'blocked') return { pages: [], vcards: [], status: 'blocked', detail: 'site refused the sitemap request', tried: [] };
  if (!sm.urls.length) return { pages: [], vcards: [], status: sm.status === 'failed' ? 'failed' : 'none', detail: 'no sitemap', tried: [] };
  const loaded = (site?.all || []).map((p) => p.url);
  const picked = pickContactPages(sm.urls, person, loaded, opts.maxPages ?? 4);
  const pages = []; const vcards = [];
  for (const u of picked) {
    if (/\.vcf$/i.test(u)) { vcards.push(u); continue; }
    const r = await fetcher(u, { ns: 'lender-site', minIntervalMs: 800, offline: opts.offline });
    if (r.error === 'refused') break;
    if (r.status !== 200 || !r.body || BLOCK_PAGE.test(r.body.slice(0, 20000))) continue;
    pages.push({ url: r.url || u, html: r.body, text: pageText(r.body), kind: 'sitemap' });
  }
  return { pages, vcards, status: pages.length || vcards.length ? 'ok' : 'none', detail: `${sm.urls.length} pages in sitemap, ${picked.length} picked`, tried: picked };
}
