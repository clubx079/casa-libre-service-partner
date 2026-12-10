// The owner's author page on the lender's own blog (/author/<slug>/): WordPress-style bylines often carry a
// bio with the author's email, phone or LinkedIn. Only pages linked from the pages we already loaded, only a
// slug that carries the owner's name, and only when the page itself names the owner.
import * as cheerio from 'cheerio';
import { cachedFetch } from '../people/cache.js';
import { pageText } from '../../extract.js';
import { nameParts, normToken } from '../people/names.js';
import { nameOffsets } from '../people/mentions.js';
import { normalizeLinkedIn } from '../people/website.js';

const sameSite = (a, b) => a.replace(/^www\./, '') === b.replace(/^www\./, '');

/** Author-page links on the loaded pages whose slug names the person, best first. Exported for tests. */
export function authorLinks(pages, person) {
  const { first, last } = nameParts(person.name);
  const f = normToken(first); const l = normToken(last);
  if (!f || !l) return [];
  const scored = new Map();
  for (const page of pages || []) {
    let base;
    try { base = new URL(page.url); } catch { continue; }
    const $ = cheerio.load(page.html || '');
    $('a[href*="/author/"]').each((_, a) => {
      let u;
      try { u = new URL($(a).attr('href'), base); } catch { return; }
      if (!sameSite(u.hostname, base.hostname)) return;
      const slug = normToken((u.pathname.match(/\/author\/([^/]+)/) || [])[1] || '');
      if (!slug) return;
      const score = (slug.includes(f) && f.length >= 3 ? 1 : 0) + (slug.includes(l) && l.length >= 3 ? 2 : 0);
      if (!score) return;
      u.hash = ''; u.search = '';
      const key = u.toString();
      scored.set(key, Math.max(scored.get(key) || 0, score));
    });
  }
  return [...scored.entries()].sort((a, b) => b[1] - a[1]).map(([u]) => u);
}

/** LinkedIn /in/ link on the page whose slug carries the person's first and last name. Exported for tests. */
export function authorLinkedIn(html, person) {
  const { first, last } = nameParts(person.name);
  const $ = cheerio.load(html || '');
  const hits = new Set();
  $('a[href*="linkedin.com/in/"]').each((_, a) => {
    const u = normalizeLinkedIn($(a).attr('href'));
    const slug = normToken((u || '').split('/in/')[1] || '');
    if (u && slug.includes(normToken(first)) && slug.includes(normToken(last))) hits.add(u);
  });
  return hits.size === 1 ? [...hits][0] : null;
}

/**
 * Load the owner's author page. opts: { site, fetch, offline }.
 * Returns { url, html, text, kind: 'author', linkedin } | null
 */
export async function findAuthorPage(lender, person, opts = {}) {
  const pages = opts.site?.all || [];
  const fetcher = opts.fetch || cachedFetch;
  for (const url of authorLinks(pages, person).slice(0, 1)) {
    const r = await fetcher(url, { ns: 'lender-site', minIntervalMs: 800, offline: opts.offline });
    if (r.status !== 200 || !r.body) continue;
    const text = pageText(r.body);
    if (!nameOffsets(text, person.name).length) continue;
    return { url: r.url || url, html: r.body, text, kind: 'author', linkedin: authorLinkedIn(r.body, person) };
  }
  return null;
}
