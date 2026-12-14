// Loads the few lender-website pages the people/contacts stages need (home, about/team/leadership, contact),
// through the disk cache, so findDecisionMaker and findContacts share one crawl.
import * as cheerio from 'cheerio';
import { cachedFetch, cacheGet, cacheSet } from './cache.js';
import { pageText } from '../../extract.js';
import { cacheGet as sigCacheGet } from '../signals/cache.js';
import { robotsAllowed } from './robots.js';

const BLOCK_PAGE = /your access to this site has been limited|attention required! \| cloudflare|<title>\s*just a moment|access denied|request unsuccessful\. incapsula|checking your browser before accessing|sucuri website firewall|are you a robot/i;

// Spanish / Portuguese pages too: nosotros, quienes-somos, sobre-nosotros, equipo, empresa, historia, quem-somos.
const TEAM_PATH = /\b(about|about-us|team|our-team|leadership|management|our-people|people|founders?|principals?|meet-[a-z-]+|who-we-are|our-story|executives?|bios?|nosotros|qui[eé]nes-?somos|sobre-nosotros|sobre-nos|quem-somos|equipo|nuestro-equipo|equipe|nossa-equipe|la-empresa|empresa|historia|hist[oó]ria|directorio|fundadores?|staff)\b/i;
const TEAM_LABEL = /^(about|about us|our team|team|leadership|management|our people|meet the team|meet our team|who we are|our story|our founders?|founders?|principals|executives|company|nosotros|qui[eé]nes somos|sobre nosotros|nuestro equipo|equipo|la empresa|empresa|historia|nuestra historia|quem somos|sobre n[oó]s|nossa equipe|equipe|a empresa)$/i;
const CONTACT_HINT = /\b(contact|contact-us|get-in-touch|reach-us|contacto|contactanos|cont[aá]ctenos|contactenos|contato|fale-conosco)\b/i;
const SKIP_LINK = /\b(loans?|loan-[a-z-]+|products?|programs?|rates|blog|news|article|articles|posts?|testimonials?|reviews?|press|media|careers?|jobs|apply|application|calculators?|faq|privacy|terms|login|log-in|sign-in|portal|category|tag|author|wp-content|wp-json|feed|cart|shop|events?|webinars?|podcasts?|videos?|resources|glossary|guides?|noticias|novedades|productos?|propiedades|inmuebles|categoria|etiqueta|tienda|carrito|privacidad|terminos|politicas?|trabaja-con-nosotros|bolsa-de-trabajo|empleos?)\b|\.(pdf|jpe?g|png|gif|zip|docx?)$/i;

export function normalizeWebsite(website) {
  if (!website) return null;
  const w = String(website).trim();
  try { return new URL(/^https?:\/\//i.test(w) ? w : 'https://' + w).toString(); } catch { return null; }
}

const sameSite = (a, b) => a.replace(/^www\./, '') === b.replace(/^www\./, '');

/** Classify internal links of the home page: { team: [url], contact: [url] } (best first). */
export function pickPeopleLinks(html, baseUrl) {
  const $ = cheerio.load(html);
  const base = new URL(baseUrl);
  const team = new Map(); const contact = new Map();
  $('a[href]').each((_, a) => {
    const href = ($(a).attr('href') || '').trim();
    if (!href || /^(mailto|tel|javascript|#)/i.test(href)) return;
    let u;
    try { u = new URL(href, base); } catch { return; }
    if (!/^https?:$/.test(u.protocol) || !sameSite(u.hostname, base.hostname)) return;
    u.hash = ''; u.search = '';
    if (u.pathname === '/' || u.pathname === base.pathname) return;
    const label = $(a).text().replace(/\s+/g, ' ').trim().toLowerCase();
    let path = u.pathname;
    try { path = decodeURIComponent(u.pathname); } catch { /* keep the encoded path */ }
    const hay = `${path.replace(/[_/]+/g, ' ')} ${label}`.toLowerCase();
    if (SKIP_LINK.test(path)) return;
    const depth = u.pathname.split('/').filter(Boolean).length;
    // Keep the URL as the site links it: some servers drop the connection on the slash-less form.
    const key = u.toString();
    const twin = key.endsWith('/') ? key.replace(/\/$/, '') : key + '/';
    if (contact.has(twin) || team.has(twin)) return;
    if (CONTACT_HINT.test(hay)) contact.set(key, Math.min(contact.get(key) ?? 99, depth));
    else if (TEAM_PATH.test(path.replace(/[_/]+/g, ' ')) || TEAM_LABEL.test(label)) {
      // Strong words (team/leadership/founder) beat a generic "about".
      const strong = /\b(team|leadership|management|people|founders?|principals?|meet|executives?|bios?|equipo|nuestro-equipo|equipe|directorio|fundadores?|staff)\b/i.test(hay) ? 0 : 1;
      const score = strong * 10 + depth;
      team.set(key, Math.min(team.get(key) ?? 99, score));
    }
  });
  const sorted = (m) => [...m.entries()].sort((a, b) => a[1] - b[1]).map(([u]) => u);
  return { team: sorted(team), contact: sorted(contact) };
}

// Site language from the record's country (Spanish / Portuguese paths and labels for Latin American businesses).
const LATIN_ES = /^(AR|BO|CL|CO|CR|CU|DO|EC|ES|GT|HN|MX|NI|PA|PE|PR|PY|SV|UY|VE|GQ)$/;
const latinLang = (lender) => lender?.lang || (LATIN_ES.test(String(lender?.country || '').toUpperCase()) ? 'es' : /^(BR|PT|AO|MZ)$/.test(String(lender?.country || '').toUpperCase()) ? 'pt' : 'en');

const offlineRun = (opts) => Boolean(opts.offline) || process.env.LENDER_OFFLINE === '1';
// Browser rendering of JS-built pages: on by default in real runs, off when a test injects its own fetcher
// (tests pass opts.renderPage to exercise it). opts.render = false turns it off.
const renderOn = (opts) => (opts.render != null ? Boolean(opts.render) : Boolean(opts.renderPage) || (!opts.fetch && !offlineRun(opts)));

/**
 * The page as a browser shows it (JS-built sites), rendered once and cached. Reuses the signals stage's
 * rendered homepage when it has one. robots.txt is obeyed; bot walls are never worked around.
 * Returns { url, html, text, rendered: true } | null. opts: { renderPage, fetch, offline }
 */
export async function renderSitePage(url, opts = {}) {
  const hit = cacheGet('lender-rendered', url);
  if (hit) return { ...hit, rendered: true };
  const sig = sigCacheGet('render', url, 7);
  if (sig?.html && !BLOCK_PAGE.test(sig.html.slice(0, 20000))) return { url: sig.url || url, html: sig.html, text: pageText(sig.html), rendered: true };
  if (!opts.renderPage && offlineRun(opts)) return null;
  if (!(await robotsAllowed(url, opts))) return null;
  try {
    const renderPage = opts.renderPage || (await import('../../browser.js')).renderPage;
    const p = await renderPage(url, 20000);
    if (!p?.html || BLOCK_PAGE.test(p.html.slice(0, 20000))) return null;
    const page = { url: p.url || url, html: p.html, text: pageText(p.html) };
    if (page.text.length >= 200 && !opts.renderPage) cacheSet('lender-rendered', url, page);
    return { ...page, rendered: true };
  } catch {
    return null;
  }
}

async function loadPage(url, opts, why = {}) {
  const fetcher = opts.fetch || cachedFetch;
  if (!(await robotsAllowed(url, opts))) { why.robots = true; return null; }
  let r = await fetcher(url, { ns: 'lender-site', minIntervalMs: 800, offline: opts.offline });
  // Network error (socket reset on a redirect): try the other trailing-slash form once.
  if (!r.status && r.error && r.error !== 'offline' && !/refused/.test(r.error)) {
    const twin = /\/$/.test(url) ? url.replace(/\/$/, '') : url + '/';
    const r2 = await fetcher(twin, { ns: 'lender-site', minIntervalMs: 800, offline: opts.offline });
    if (r2.status) r = r2;
  }
  if (r.status === 403 || r.status === 429 || /refused/.test(r.error || '') || (r.body && BLOCK_PAGE.test(r.body.slice(0, 20000)))) why.blocked = true;
  const render = renderOn(opts);
  let page = null;
  if (r.status === 200 && r.body && !BLOCK_PAGE.test(r.body.slice(0, 20000))) {
    page = { url: r.url || url, html: r.body, text: pageText(r.body) };
    if (page.text.length >= 300 || !render) return page;
  }
  // A refusal / challenge page is respected: no browser retry to get around it.
  if (why.blocked) return null;
  if (r.status && r.status !== 200) return null;
  if (!render) return null;
  // JS-built sites (an empty shell in the plain HTML): render once in the headless browser, within the budget.
  const budget = opts.renderBudget;
  if (budget && budget.left <= 0) return page;
  if (budget) budget.left -= 1;
  const rendered = await renderSitePage(url, opts);
  return rendered && rendered.text.length > (page?.text.length || 0) ? rendered : page;
}

const STRONG_TEAM = /\b(team|our-team|leadership|management|our-people|people|founders?|principals?|meet-[a-z-]+|executives?|bios?|who-we-are|our-story|about-us|about|nosotros|qui[eé]nes-?somos|sobre-nosotros|quem-somos|equipo|nuestro-equipo|equipe|empresa|la-empresa|historia|directorio|fundadores?|staff)\b/i;
const locs = (xml) => [...String(xml || '').matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]\s]+)\s*(?:\]\]>)?\s*<\/loc>/gi)].map((m) => m[1].replace(/&amp;/g, '&'));

/**
 * About/team pages listed in the site's sitemap.xml but not in its menu ("/meet-the-founder", "/our-principals").
 * Follows a sitemap index to its page sitemaps (WordPress page-sitemap.xml / wp-sitemap-posts-page-1.xml).
 * Exported for tests. Returns [url] best first.
 */
export async function sitemapTeamUrls(homeUrl, opts = {}) {
  const fetcher = opts.fetch || cachedFetch;
  let base;
  try { base = new URL(homeUrl); } catch { return []; }
  const get = async (u) => {
    const r = await fetcher(u, { ns: 'lender-site', minIntervalMs: 800, offline: opts.offline, accept: 'application/xml,text/xml,*/*;q=0.8' });
    return r.status === 200 && /<(urlset|sitemapindex)\b/i.test(r.body || '') ? r.body : null;
  };
  let xml = await get(new URL('/sitemap.xml', base).toString());
  if (!xml) xml = await get(new URL('/wp-sitemap.xml', base).toString());
  if (!xml) return [];
  let urls = [];
  if (/<sitemapindex\b/i.test(xml)) {
    const children = locs(xml).filter((u) => /page/i.test(u) && !/post_tag|category|author|product/i.test(u)).slice(0, 2);
    for (const c of children) urls.push(...locs(await get(c)));
  } else urls = locs(xml);
  const scored = [];
  for (const raw of urls) {
    let u;
    try { u = new URL(raw); } catch { continue; }
    if (!sameSite(u.hostname, base.hostname) || SKIP_LINK.test(u.pathname)) continue;
    let pth = u.pathname;
    try { pth = decodeURIComponent(pth); } catch { /* encoded */ }
    const segs = pth.split('/').filter(Boolean);
    if (!segs.length || segs.length > 2 || !STRONG_TEAM.test(segs.join(' '))) continue;
    const strong = /\b(team|leadership|management|people|founders?|principals?|meet|executives?|bios?|equipo|nuestro-equipo|equipe|directorio|fundadores?|staff)\b/i.test(segs.join(' ')) ? 0 : 1;
    scored.push([u.toString(), strong * 10 + segs.length]);
  }
  return [...new Map(scored.map(([u, sc]) => [u.replace(/\/$/, ''), [u, sc]])).values()].sort((a, b) => a[1] - b[1]).map(([u]) => u);
}

/**
 * Load the lender's home + up to 3 about/team pages + 1 contact page.
 * Team pages: menu links first, then team pages listed only in sitemap.xml, then common paths.
 * opts: { fetch, render (default: on in real runs, off with an injected fetch), renderPage, offline, maxTeam, maxRenders, noContactProbe }
 * Returns { home, team: [page], contact: [page], all: [page], error, blocked, fromSitemap: [url] }
 */
export async function loadLenderSite(lender, opts = {}) {
  const start = normalizeWebsite(lender.website || (lender.domain ? `https://${lender.domain}` : null));
  const out = { home: null, team: [], contact: [], all: [], error: null, blocked: false, fromSitemap: [] };
  if (!start) { out.error = 'no website'; return out; }
  const why = {};
  // At most 3 browser renders per site (home, contact, one team page): JS shells only.
  opts = { ...opts, renderBudget: opts.renderBudget || { left: opts.maxRenders ?? 3 } };
  const home = await loadPage(start, opts, why);
  if (!home) { out.error = why.robots ? 'website disallowed by robots.txt (not fetched)' : why.blocked ? 'website blocked us (challenge / access denied page)' : 'website unreachable'; out.blocked = Boolean(why.blocked); out.robots = Boolean(why.robots); return out; }
  home.kind = 'home';
  out.home = home;
  const max = opts.maxTeam ?? 3;
  const links = pickPeopleLinks(home.html, home.url);
  const key = (u) => u.replace(/\/$/, '');
  const tried = new Set([key(home.url)]);
  const tryTeam = async (u) => {
    if (out.team.length >= max || tried.has(key(u))) return false;
    tried.add(key(u));
    const p = await loadPage(u, opts);
    if (!p || key(p.url) === key(home.url)) return false;
    if (key(p.url) !== key(u) && tried.has(key(p.url))) return false; // redirected to a page already read
    tried.add(key(p.url));
    p.kind = 'team';
    out.team.push(p);
    return true;
  };
  for (const u of links.team.slice(0, max)) await tryTeam(u);
  // Menus often link only "About"; the leadership page may exist only in the sitemap.
  if (out.team.length < max && !opts.noSitemap) {
    const strongInMenu = links.team.some((u) => /\b(team|leadership|management|people|founders?|principals?|meet|executives?|bios?|equipo|nuestro-equipo|equipe|directorio|fundadores?|staff)\b/i.test(new URL(u).pathname));
    if (!strongInMenu) {
      for (const u of (await sitemapTeamUrls(home.url, opts).catch(() => [])).slice(0, 4)) {
        if (await tryTeam(u)) out.fromSitemap.push(u);
        if (out.team.length >= max) break;
      }
    }
  }
  const lang = latinLang(lender);
  if (!out.team.length) {
    const base = new URL(home.url);
    // Spanish / Portuguese sites: their own paths first (the English ones are still tried after).
    const paths = lang === 'es' ? ['/nosotros', '/quienes-somos', '/sobre-nosotros', '/empresa', '/equipo']
      : lang === 'pt' ? ['/quem-somos', '/sobre', '/sobre-nos', '/empresa', '/equipe'] : [];
    for (const p of [...paths, '/about', '/about-us', '/team', '/our-team', '/leadership']) {
      if (out.team.length >= (lang === 'en' ? max : 1)) break;
      await tryTeam(new URL(p, base).toString());
    }
  }
  for (const u of links.contact.slice(0, 1)) {
    const p = await loadPage(u, opts);
    if (p) { p.kind = 'contact'; out.contact.push(p); }
  }
  // No contact link in the menu (or it failed): the usual contact paths, once.
  if (!out.contact.length && !opts.noContactProbe) {
    const base = new URL(home.url);
    const contactPaths = lang === 'es' ? ['/contacto', '/contactenos', '/contact']
      : lang === 'pt' ? ['/contato', '/fale-conosco', '/contact'] : ['/contact-us', '/contact'];
    for (const path of contactPaths) {
      const u = new URL(path, base).toString();
      if (tried.has(key(u))) continue;
      tried.add(key(u));
      const p = await loadPage(u, opts);
      if (!p || (key(p.url) !== key(u) && tried.has(key(p.url)))) continue;
      p.kind = 'contact'; p.probed = true;
      out.contact.push(p);
      break;
    }
  }
  out.all = [home, ...out.team, ...out.contact];
  return out;
}
