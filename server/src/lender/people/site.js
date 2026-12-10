// Loads the few lender-website pages the people/contacts stages need (home, about/team/leadership, contact),
// through the disk cache, so findDecisionMaker and findContacts share one crawl.
import * as cheerio from 'cheerio';
import { cachedFetch, cacheGet, cacheSet } from './cache.js';
import { pageText } from '../../extract.js';

const BLOCK_PAGE = /your access to this site has been limited|attention required! \| cloudflare|<title>\s*just a moment|access denied|request unsuccessful\. incapsula|checking your browser before accessing|sucuri website firewall|are you a robot/i;

const TEAM_PATH = /\b(about|about-us|team|our-team|leadership|management|our-people|people|founders?|principals?|meet-[a-z-]+|who-we-are|our-story|executives?|bios?)\b/i;
const TEAM_LABEL = /^(about|about us|our team|team|leadership|management|our people|meet the team|meet our team|who we are|our story|our founders?|founders?|principals|executives|company)$/i;
const CONTACT_HINT = /\b(contact|contact-us|get-in-touch|reach-us)\b/i;
const SKIP_LINK = /\b(loans?|loan-[a-z-]+|products?|programs?|rates|blog|news|article|articles|posts?|testimonials?|reviews?|press|media|careers?|jobs|apply|application|calculators?|faq|privacy|terms|login|log-in|sign-in|portal|category|tag|author|wp-content|wp-json|feed|cart|shop|events?|webinars?|podcasts?|videos?|resources|glossary|guides?)\b|\.(pdf|jpe?g|png|gif|zip|docx?)$/i;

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
    const hay = `${u.pathname.replace(/[_/]+/g, ' ')} ${label}`.toLowerCase();
    if (SKIP_LINK.test(u.pathname)) return;
    const depth = u.pathname.split('/').filter(Boolean).length;
    const key = u.toString().replace(/\/$/, '');
    if (CONTACT_HINT.test(hay)) contact.set(key, Math.min(contact.get(key) ?? 99, depth));
    else if (TEAM_PATH.test(u.pathname.replace(/[_/]+/g, ' ')) || TEAM_LABEL.test(label)) {
      // Strong words (team/leadership/founder) beat a generic "about".
      const strong = /\b(team|leadership|management|people|founders?|principals?|meet|executives?|bios?)\b/i.test(hay) ? 0 : 1;
      const score = strong * 10 + depth;
      team.set(key, Math.min(team.get(key) ?? 99, score));
    }
  });
  const sorted = (m) => [...m.entries()].sort((a, b) => a[1] - b[1]).map(([u]) => u);
  return { team: sorted(team), contact: sorted(contact) };
}

async function loadPage(url, opts) {
  const fetcher = opts.fetch || cachedFetch;
  const r = await fetcher(url, { ns: 'lender-site', minIntervalMs: 800, offline: opts.offline });
  if (r.status === 200 && r.body && !BLOCK_PAGE.test(r.body.slice(0, 20000))) {
    const text = pageText(r.body);
    if (text.length >= 300 || !opts.render) return { url: r.url || url, html: r.body, text };
  }
  if (r.status && r.status !== 200 && r.status !== 403 && r.status !== 503) return null;
  if (!opts.render || opts.offline || process.env.LENDER_OFFLINE === '1') return null;
  // JS-built sites: render once in the existing headless browser and cache the HTML.
  const cached = cacheGet('lender-rendered', url);
  if (cached) return cached;
  try {
    const { renderPage } = await import('../../browser.js');
    const p = await renderPage(url, 20000);
    if (!p?.html || BLOCK_PAGE.test(p.html.slice(0, 20000))) return null;
    const page = { url: p.url, html: p.html, text: pageText(p.html) };
    if (page.text.length >= 200) cacheSet('lender-rendered', url, page);
    return page;
  } catch {
    return null;
  }
}

/**
 * Load the lender's home + up to 3 about/team pages + 1 contact page.
 * opts: { fetch, render (default false), offline, maxTeam }
 * Returns { home, team: [page], contact: [page], all: [page], error }
 */
export async function loadLenderSite(lender, opts = {}) {
  const start = normalizeWebsite(lender.website || (lender.domain ? `https://${lender.domain}` : null));
  const out = { home: null, team: [], contact: [], all: [], error: null };
  if (!start) { out.error = 'no website'; return out; }
  const home = await loadPage(start, opts);
  if (!home) { out.error = 'website unreachable'; return out; }
  home.kind = 'home';
  out.home = home;
  const links = pickPeopleLinks(home.html, home.url);
  let teamUrls = links.team.slice(0, opts.maxTeam ?? 3);
  if (!teamUrls.length) {
    const base = new URL(home.url);
    teamUrls = ['/about', '/about-us', '/team', '/our-team', '/leadership'].map((p) => new URL(p, base).toString());
  }
  for (const u of teamUrls) {
    if (out.team.length >= (opts.maxTeam ?? 3)) break;
    const p = await loadPage(u, opts);
    if (p && p.url.replace(/\/$/, '') !== home.url.replace(/\/$/, '')) { p.kind = 'team'; out.team.push(p); }
  }
  for (const u of links.contact.slice(0, 1)) {
    const p = await loadPage(u, opts);
    if (p) { p.kind = 'contact'; out.contact.push(p); }
  }
  out.all = [home, ...out.team, ...out.contact];
  return out;
}
