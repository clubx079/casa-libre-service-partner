// Website reachability + quality: https, phone shown, contact form, apply flow, copyright year,
// platform, mobile viewport and obvious issues. fetchSitePages() does the (cached) I/O;
// analyzeSite() is pure and unit-tested on saved pages.
import * as cheerio from 'cheerio';
import { renderPage } from '../../browser.js';
import { pageText } from '../../extract.js';
import { pagePhones } from '../contacts/phones.js';
import { collectWhatsApp } from '../contacts/whatsapp.js';
import { parseRobots, robotsAllows } from '../sources/fetch.js';
import { fetchText, cached, net } from './cache.js';
import { SLOW_SECONDS } from '../pitch.js';

const BLOCK_PAGE = /your access to this site has been limited|attention required! \| cloudflare|<title>\s*just a moment|access denied|request unsuccessful\. incapsula|checking your browser|verify you are (a )?human|ddos protection by|sucuri website firewall|are you a robot|<title>\s*403 forbidden/i;
// Parked / for-sale / ad-feed landers (the domain does not host a real business site).
export const PARKED = /this domain (is|may be) for sale|buy this domain|domain is parked|domain may be for sale|parkingcrew|sedoparking|sedo\.com\/search|bodis\.com|parklogic|above\.com\/marketplace|hugedomains\.com|afternic\.com|dan\.com\/buy-domain|findresultsquick\.com|cdn-fileserver\.com\/bping|searchhounds|godaddy\.com\/domainsearch|domainmarket\.com|undeveloped\.com/i;

export { SLOW_SECONDS };

const textLen = (html) => String(html || '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/gi, ' ').replace(/\s+/g, ' ').length;

function homeCandidates(lender) {
  const list = [];
  if (lender.website) list.push(/^https?:/i.test(lender.website) ? lender.website : `https://${lender.website}`);
  if (lender.domain) list.push(`https://${lender.domain}/`, `https://www.${lender.domain}/`, `http://${lender.domain}/`);
  return [...new Set(list)];
}

export async function render(url) {
  if (net.offline) return null;
  return cached('render', url, 7, async () => {
    try { const r = await renderPage(url, 25000); return { status: 200, url: r.url, html: r.html }; } catch (e) { return { status: 0, url, html: '', error: e.message.split('\n')[0].slice(0, 120) }; }
  }, (v) => v && v.html && !BLOCK_PAGE.test(v.html.slice(0, 30000)));
}

/** Load one page: static fetch first, browser render when blocked / empty (JS-built sites). */
export async function loadPage(url, { allowRender = true } = {}) {
  const r = await fetchText(url, { ns: 'site', maxAgeDays: 7 });
  const isHtml = !r.contentType || /html|xml|text/i.test(r.contentType);
  let page = { url: r.url, requested: url, status: r.status, html: isHtml ? r.body : '', rendered: false, error: r.error, loadMs: r.ms ?? null };
  const blocked = page.html && BLOCK_PAGE.test(page.html.slice(0, 30000));
  if (allowRender && (r.status === 0 || r.status === 403 || r.status === 429 || r.status >= 500 || blocked || (r.status === 200 && textLen(page.html) < 600))) {
    const rr = await render(url);
    if (rr?.html && !BLOCK_PAGE.test(rr.html.slice(0, 30000))) page = { url: rr.url, requested: url, status: 200, html: rr.html, rendered: true, error: null, staticStatus: r.status, loadMs: r.status === 200 ? r.ms ?? null : null };
    else if (blocked) page.blocked = true;
  }
  return page;
}

const SUB_PAGE = [
  ['contact', /contact|get-in-touch|reach-us/i],
  ['apply', /apply|application|get-started|get-a-quote|request-a-quote|submit-a-(deal|loan)|loan-request|pre-?qual|get-funded|term-sheet/i],
];

/** Internal links worth a second look (contact + apply), max one each. */
export function pickSubPages(html, baseUrl) {
  const $ = cheerio.load(html || '');
  const out = {};
  let base;
  try { base = new URL(baseUrl); } catch { return out; }
  const host = base.hostname.replace(/^www\./, '');
  $('a[href]').each((_, a) => {
    const href = $(a).attr('href') || '';
    if (/^(mailto|tel|javascript|#)/i.test(href)) return;
    let u;
    try { u = new URL(href, base); } catch { return; }
    if (!/^https?:$/.test(u.protocol) || u.pathname === '/' || /\.(pdf|jpe?g|png|docx?|zip)$/i.test(u.pathname)) return;
    const sameSite = u.hostname.replace(/^www\./, '') === host || u.hostname.endsWith('.' + host);
    if (!sameSite) return;
    u.hash = '';
    const hay = `${u.pathname} ${$(a).text()}`;
    for (const [kind, re] of SUB_PAGE) if (!out[kind] && re.test(hay)) out[kind] = u.toString();
  });
  return out;
}

/** Fetch homepage (+contact/apply pages). Returns { home, pages: [{kind,url,status,html,rendered}], tried }. */
export async function fetchSitePages(lender) {
  const tried = [];
  let home = null;
  for (const url of homeCandidates(lender)) {
    const p = await loadPage(url);
    tried.push({ url, status: p.status, error: p.error || null });
    if (p.status >= 200 && p.status < 400 && p.html && !p.blocked) { home = p; break; }
    if (!home && p.html) home = p; // keep an error page in case nothing else answers
  }
  // Every candidate failed at the network level (DNS hiccup, timeout): wait and try once more.
  const netFail = (t) => t.status === 0;
  if (!home && tried.length && tried.every(netFail)) {
    await new Promise((r) => setTimeout(r, net.offline ? 0 : 8000));
    for (const url of homeCandidates(lender).slice(0, 2)) {
      const p = await loadPage(url);
      tried.push({ url, status: p.status, error: p.error || null, retry: true });
      if (p.status >= 200 && p.status < 400 && p.html && !p.blocked) { home = p; break; }
    }
  }
  const pages = [];
  if (home?.html && home.status >= 200 && home.status < 400) {
    pages.push({ kind: 'home', ...home });
    const subs = pickSubPages(home.html, home.url);
    for (const [kind, url] of Object.entries(subs)) {
      const p = await loadPage(url, { allowRender: home.rendered });
      pages.push({ kind, ...p });
    }
  }
  return { home, pages, tried };
}

// ---------- pure analysis ----------

const PLATFORMS = [
  ['wix', /static\.wixstatic\.com|wix-bolt|_wixCssImports|content="Wix\.com Website Builder"|wix-warmup-data/i, true],
  ['squarespace', /static1\.squarespace\.com|squarespace-cdn\.com|<!-- This is Squarespace\. -->|Squarespace\.Constants/i, true],
  ['godaddy', /img1\.wsimg\.com|Starfield Technologies; Go Daddy Website Builder|godaddy website builder|websites\.godaddy\.com/i, true],
  ['weebly', /editmysite\.com|weebly\.com\/weebly/i, true],
  ['duda', /irp\.cdn-website\.com|lirp\.cdn-website\.com|dudaone|multiscreensite/i, true],
  ['site123', /site123\.me|cdn-cms\.f-static\.com/i, true],
  ['jimdo', /jimdo\.com|jimcdn\.com/i, true],
  ['google_sites', /sites\.google\.com\/view/i, true],
  ['gohighlevel', /leadconnectorhq\.com|msgsndr\.com|assets\.cdn\.filesafe\.space/i, true],
  ['webflow', /data-wf-page|webflow\.(com|io)\/|assets\.website-files\.com|cdn\.prod\.website-files\.com/i, false],
  ['hubspot_cms', /<meta name="generator" content="HubSpot"|\.hs-sites\.com|hubspotusercontent/i, false],
  ['shopify', /cdn\.shopify\.com/i, false],
  ['framer', /framerusercontent\.com|framer\.com\/m\//i, false],
  ['wordpress', /wp-content\/|wp-includes\/|<meta name="generator" content="WordPress/i, false],
  ['drupal', /Drupal\.settings|<meta name="Generator" content="Drupal/i, false],
  ['joomla', /<meta name="generator" content="Joomla/i, false],
];
export const BUILDER_PLATFORMS = new Set(PLATFORMS.filter(([, , b]) => b).map(([n]) => n));

export function detectPlatform(html) {
  for (const [name, re] of PLATFORMS) if (re.test(html || '')) return name;
  if (/__NEXT_DATA__|\/_next\/static/.test(html || '')) return 'custom (Next.js)';
  if (/___gatsby|gatsby-/.test(html || '')) return 'custom (Gatsby)';
  return html ? 'custom' : null;
}

const FORM_EMBED = /jotform\.com|typeform\.com|forms\.hsforms\.com|js\.hsforms\.net|hbspt\.forms|wufoo\.com|cognitoforms\.com|formstack\.com|123formbuilder|docs\.google\.com\/forms|forms\.office\.com|formsite\.com|paperform\.co|tally\.so|form\.jotform|leadconnectorhq\.com\/widget\/form|wixui-form|data-hook="form|"formId"|gform_wrapper|wpforms|wpcf7|elementor-form|nf-form-cont|fluentform|forminator|squarespace-form|sqs-block-form|ninja-forms/i;
const APPLY_TEXT = /\b(apply( now| online| today| for a loan)?|loan application|get (pre-?)?(approved|qualified)|get (a |your )?(quote|term sheet|rate)|get funded|get started|request (a )?(quote|term sheet|loan)|submit (a |your )?(deal|loan|scenario)|start (your )?application|pre-?qualify)\b/i;
const APPLY_HOSTS = /lendingwise|liquidlogics|baseline\.software|loanfront|blend\.com|floify|mortgage-application|applyonline|\/apply\b|borrower(-| )portal/i;
const PLACEHOLDER = /lorem ipsum|under construction|coming soon!?<|website coming soon|your (company|business) name here|sample page|just another wordpress site|hello world!/i;

function countFields($, form) {
  return $(form).find('input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, select').length;
}

function hasRealForm(html) {
  const $ = cheerio.load(html || '');
  let real = false;
  $('form').each((_, f) => {
    const role = ($(f).attr('role') || '') + ' ' + ($(f).attr('class') || '') + ' ' + ($(f).attr('action') || '');
    if (/search/i.test(role) || ($(f).find('input[name=s], input[name=q]').length && countFields($, f) <= 1)) return;
    if (countFields($, f) >= 2) real = true;
  });
  return real || FORM_EMBED.test(html || '');
}

export function copyrightYear(text) {
  const now = new Date().getFullYear();
  let best = null;
  for (const m of String(text || '').matchAll(/(?:©|&copy;|\(c\)|copyright)\s*(?:[^0-9\n]{0,40}?)?((?:19|20)\d{2})(?:\s*[-–—]\s*((?:19|20)\d{2}))?/gi)) {
    const y = Number(m[2] || m[1]);
    if (y <= now + 1 && (!best || y > best)) best = y;
  }
  return best;
}

/**
 * Pure: site-quality facts from fetched pages.
 * input: { pages: [{ kind, url, status, html, rendered }], tried: [{url,status,error}] }
 */
export function analyzeSite({ pages = [], tried = [] } = {}, { now = new Date() } = {}) {
  const ok = pages.filter((p) => p.html && p.status >= 200 && p.status < 400);
  const home = ok.find((p) => p.kind === 'home');
  const issues = [];
  if (!home) {
    const why = tried.map((t) => `${t.url} → ${t.status || t.error || 'no answer'}`).join('; ');
    // Only network errors and not a clean "domain does not exist": we don't know (blank beats wrong).
    const transient = tried.length > 0 && tried.every((t) => t.status === 0) && tried.some((t) => !/ENOTFOUND|offline/.test(t.error || ''));
    if (transient) {
      return { reachable: null, https: null, hasPhone: null, hasForm: null, hasApply: null, copyrightYear: null, platform: null, mobileViewport: null,
        issues: [], phones: [], url: tried[0]?.url || null, evidence: `Not checked: network errors (${why})` };
    }
    return { reachable: false, https: null, hasPhone: null, hasForm: null, hasApply: null, copyrightYear: null, platform: null, mobileViewport: null,
      issues: ['site unreachable'], phones: [], url: tried[0]?.url || null, evidence: `Homepage did not load (${why || 'no URL'})` };
  }
  if (PARKED.test(home.html.slice(0, 200000))) {
    return { reachable: false, parked: true, https: /^https:/i.test(home.url), hasPhone: null, hasForm: null, hasApply: null, copyrightYear: null, platform: null, mobileViewport: null,
      issues: ['parked / for-sale / ad-feed domain (no real site)'], phones: [], url: home.url, evidence: `${home.url} serves a parked or ad-feed page, not a lender site` };
  }
  const htmlAll = ok.map((p) => p.html).join('\n');
  const https = /^https:/i.test(home.url);
  const phones = [];
  for (const p of ok) {
    const $ = cheerio.load(p.html);
    // Same rules as the contacts stage: tel links, schema.org, text; no fax / agency / hotline numbers.
    for (const ph of pagePhones({ html: p.html, url: p.url })) if (!phones.some((x) => x.e164 === ph.e164)) phones.push({ e164: ph.e164, display: ph.value, type: ph.type, source: ph.how, url: p.url });
  }
  // WhatsApp links / "WhatsApp: +1 ..." text on the same pages (each with the page it was seen on).
  const whatsapp = collectWhatsApp(ok).business.map(({ value, e164, url, how }) => ({ value, e164, url, how }));
  const homeText = pageText(home.html);
  const $h = cheerio.load(home.html);
  const viewport = $h('meta[name="viewport"]').attr('content') || '';
  const mobileViewport = /width\s*=\s*device-width/i.test(viewport);
  const platform = detectPlatform(home.html);
  const hasForm = ok.some((p) => hasRealForm(p.html));
  let hasApply = APPLY_HOSTS.test(htmlAll);
  ok.forEach((p) => {
    const $ = cheerio.load(p.html);
    $('a, button').each((_, el) => { if (!hasApply && APPLY_TEXT.test($(el).text().replace(/\s+/g, ' ').slice(0, 80))) hasApply = true; });
  });
  const year = copyrightYear(home.html.slice(-40000)) || copyrightYear(homeText);
  // Time to download the homepage HTML (static fetch; not measured when it came from a browser render only).
  const loadSeconds = home.loadMs != null ? Math.round(home.loadMs / 100) / 10 : null;

  if (!https) issues.push('no SSL (site served over http)');
  if (!mobileViewport) issues.push('no mobile viewport tag');
  if (!phones.length) issues.push('no phone number shown');
  if (!hasForm) issues.push('no contact/application form found');
  if (year && year <= now.getFullYear() - 2) issues.push(`copyright year ${year} (stale)`);
  if (PLACEHOLDER.test(home.html)) issues.push('placeholder text on homepage');
  if (textLen(home.html) < 500 && !home.rendered) issues.push('very little text on homepage');
  for (const p of pages) if (p.kind !== 'home' && p.status >= 400) issues.push(`broken page ${p.requested || p.url} (${p.status})`);
  if (homeText.length < 300) issues.push('very thin homepage content');
  if (loadSeconds != null && loadSeconds >= SLOW_SECONDS) issues.push(`slow homepage (${loadSeconds}s to download)`);

  return {
    reachable: true,
    https,
    hasPhone: phones.length > 0,
    hasForm,
    hasApply,
    copyrightYear: year,
    platform,
    builder: BUILDER_PLATFORMS.has(platform),
    mobileViewport,
    rendered: Boolean(home.rendered),
    loadSeconds,
    issues: [...new Set(issues)],
    phones,
    whatsapp,
    url: home.url,
    pagesChecked: ok.map((p) => p.url),
    scale: lenderScale(ok.map((p) => pageText(p.html)).join('\n')),
    evidence: `Checked ${ok.length} page(s): ${ok.map((p) => p.url).join(', ')}`,
  };
}

/**
 * Pure: size claims a lender makes about itself ("$11.3 billion funded", "NYSE: VEL",
 * "backed by ... a publicly traded REIT"). Big claims mark big, hard-to-reach lenders.
 */
export function lenderScale(text) {
  const t = String(text || '');
  let billions = null; let quote = null;
  for (const m of t.matchAll(/\$\s?(\d{1,3}(?:\.\d{1,2})?)\s?(?:\+\s?)?(billion|bn|b)\b/gi)) {
    const v = Number(m[1]);
    if (v > 0 && v < 1000 && (billions == null || v > billions)) { billions = v; quote = t.slice(Math.max(0, m.index - 40), m.index + m[0].length + 30).replace(/\s+/g, ' ').trim(); }
  }
  const pub = t.match(/.{0,40}\b(NYSE|NASDAQ)\s?:\s?[A-Z]{1,5}\b.{0,20}|.{0,40}publicly[- ]traded.{0,40}/i);
  return { fundedBillions: billions, fundedQuote: quote, publicCompany: Boolean(pub), publicQuote: pub ? pub[0].replace(/\s+/g, ' ').trim() : null };
}

// ---------- /llms.txt ----------

/** Pure: is this answer a real llms.txt (plain text / markdown, not an HTML page or a soft 404)? */
export function isLlmsTxt(r) {
  if (!r || r.status !== 200) return false;
  const body = String(r.body || '').trim();
  if (body.length < 20 || /^<(!doctype|html|head|body|\?xml)/i.test(body) || /<html[\s>]/i.test(body.slice(0, 2000))) return false;
  if (r.contentType && /html/i.test(r.contentType)) return false;
  return /^#|\n#|\]\(https?:|^>|\bllms?\b/i.test(body) || body.split('\n').length >= 3;
}

/**
 * Does the site publish /llms.txt (the file AI assistants read to describe a business)? robots.txt is
 * checked first. Returns { present: true|false|null, url, detail }.
 */
export async function checkLlmsTxt(siteUrl) {
  let origin;
  try { origin = new URL(siteUrl).origin; } catch { return { present: null, url: null, detail: 'no site URL' }; }
  const url = `${origin}/llms.txt`;
  if (net.offline) return { present: null, url, detail: 'offline run' };
  const robots = await fetchText(`${origin}/robots.txt`, { ns: 'site', maxAgeDays: 14 });
  const rules = robots.status === 200 && !/<html[\s>]/i.test(robots.body.slice(0, 500)) ? parseRobots(robots.body) : null;
  if (rules && !robotsAllows(rules, '/llms.txt')) return { present: null, url, detail: 'robots.txt disallows /llms.txt (not fetched)' };
  const r = await fetchText(url, { ns: 'site', maxAgeDays: 14 });
  if (r.status === 0) return { present: null, url, detail: `not checked (${r.error || 'network error'})` };
  if (r.status === 403 || r.status === 429) return { present: null, url, detail: `site refused the request (${r.status})` };
  const present = isLlmsTxt(r);
  const lines = String(r.body || '').trim().split('\n').length;
  return { present, url, detail: present ? `${url} exists (${lines} lines)` : r.status === 200 ? `${url} answers with a page, not an llms.txt file` : `${url} not found (${r.status})` };
}
