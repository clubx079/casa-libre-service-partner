// Texas officers, free: the Comptroller's franchise-tax account status page shows the latest Public Information
// Report (PIR) of every Texas LLC/corporation: officers, directors, managers, members, with title and address.
//  1. Name search: data.texas.gov "Active Franchise Taxpayers" (9cir-efmm, official open data, Socrata JSON, no key)
//     gives taxpayer number + address of active entities.
//  2. Officers: the public detail page comptroller.texas.gov/taxes/franchise/account-status/search/<taxpayer no.>
//     (robots.txt allows /taxes/) is built in the browser, so it is rendered once with the existing headless
//     browser and cached. The page's own data endpoint (/data-search/) is disallowed by robots.txt, so we never
//     call it directly. A challenge / block page means we skip the lookup.
// (SOSDirect, the Secretary of State's own search, is paid.)
import * as cheerio from 'cheerio';
import { cachedJson, cacheGet, cacheSet, rateLimit } from '../cache.js';
import { cleanPersonName, isPersonName } from '../names.js';
import { likeTerm, soqlString } from './opendata.js';

export const TX_DETAIL = (id) => `https://comptroller.texas.gov/taxes/franchise/account-status/search/${id}`;
const BLOCK = /just a moment|attention required|access denied|captcha|are you a robot|request unsuccessful/i;
const clean = (s) => String(s || '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();

// The report stores titles in 10 characters ("VICE PRESI", "MANAGING M"): expand a cut title when exactly one
// known title starts with it.
const TX_TITLES = ['President', 'Vice President', 'Executive Vice President', 'Secretary', 'Assistant Secretary', 'Treasurer',
  'Director', 'Manager', 'Managing Member', 'Managing Partner', 'Managing Director', 'Member', 'Partner', 'General Partner',
  'Limited Partner', 'Chief Executive Officer', 'Chief Financial Officer', 'Chief Operating Officer', 'Chairman', 'Owner',
  'Officer', 'Governing Person', 'Sole Member', 'Authorized Member', 'Founder', 'Principal', 'Chief Executive', 'Organizer'];
export function expandTxTitle(raw) {
  const t = clean(raw).toLowerCase().replace(/^asst\b/, 'assistant').replace(/^exec\b/, 'executive').replace(/^(mng|mgng)\b/, 'managing');
  if (!t) return '';
  const exact = TX_TITLES.find((x) => x.toLowerCase() === t);
  if (exact) return exact;
  const starts = TX_TITLES.filter((x) => x.toLowerCase().startsWith(t));
  if (clean(raw).length >= 9 && starts.length) {
    // Shortest completion: "MANAGING M" -> "Managing Member"; "PRESIDENT" stays "President".
    return starts.sort((a, b) => a.length - b.length)[0];
  }
  return t.replace(/\b([a-z])/g, (c) => c.toUpperCase()).replace(/\b(Ceo|Cfo|Coo)\b/g, (w) => w.toUpperCase());
}

/** One open-data row -> register entry (officers not loaded yet). Exported for tests. */
export function txRowToEntry(row) {
  return {
    url: TX_DETAIL(row.taxpayer_number),
    state: 'TX',
    company: row.taxpayer_name,
    entityType: row.taxpayer_organizational_type || null,
    documentNumber: row.secretary_of_state_sos_or_coa_file_number || null,
    taxpayerId: row.taxpayer_number,
    status: row.right_to_transact_business_code === 'A' || row.sos_status_code === 'A' ? 'Active' : (row.sos_status_code || null),
    principalAddress: [row.taxpayer_address, row.taxpayer_city, `${row.taxpayer_state || ''} ${row.taxpayer_zip || ''}`.trim()].filter(Boolean).join(', ') || null,
    cities: [row.taxpayer_city].filter(Boolean),
    agent: null,
    officers: [],
    officersPending: true,
    agency: 'Texas Comptroller of Public Accounts (franchise tax PIR)',
  };
}

/** Parse the rendered account-status page. Exported for tests. Returns { company, year, agent, officers } | null */
export function parseTxDetail(html) {
  if (!html || BLOCK.test(String(html).slice(0, 4000))) return null;
  const $ = cheerio.load(html);
  const company = clean($('#content h2').first().text()) || null;
  const header = clean($('h4').filter((_, h) => /public information report/i.test($(h).text())).first().text());
  const year = Number(header.match(/(19|20)\d{2}/)?.[0]) || null;
  let agent = null;
  $('#content .row').each((_, row) => {
    if (/registered agent name/i.test($(row).find('.grey-blocks').text())) agent = clean($(row).find('.results-blocks').text()) || null;
  });
  const officers = [];
  $('table tbody tr').each((_, tr) => {
    const title = clean($(tr).find('th').first().text());
    const td = $(tr).find('td').first();
    const rawName = clean(td.find('strong').first().text());
    if (!rawName || /report not on file/i.test(title)) return;
    const lines = (td.html() || '').split(/<br\s*\/?>/i).map((h) => clean(cheerio.load(`<x>${h}</x>`)('x').text())).filter(Boolean);
    const address = lines.filter((l) => l !== rawName && !/^source:/i.test(l)).join(', ');
    const name = cleanPersonName(rawName);
    officers.push({ title: expandTxTitle(title), rawName, name, isPerson: isPersonName(name), address });
  });
  if (!company && !officers.length) return null;
  return { company, year, agent, officers };
}

/** Active Texas entities whose name contains the lender's core name. */
export async function lookupTx(ctx) {
  const term = likeTerm(ctx.names[0]);
  if (term.length < 4) return [];
  const url = `https://data.texas.gov/resource/9cir-efmm.json?$limit=20&$where=${encodeURIComponent(`upper(taxpayer_name) like '%${soqlString(term)}%'`)}`;
  const get = () => (ctx.fetchJson || cachedJson)(url, { ns: 'register-tx-opendata', minIntervalMs: 500, maxAgeDays: 60, offline: ctx.offline, timeoutMs: 25000 });
  let rows = await get();
  if (rows == null && !ctx.offline && process.env.LENDER_OFFLINE !== '1') rows = await get(); // the portal is slow at times
  return Array.isArray(rows) ? rows.map(txRowToEntry) : [];
}

/**
 * Fill entry.officers from the rendered PIR page. ctx.render: injectable (url) => { html } for tests.
 * Returns { ok, why } (why = 'blocked' | 'offline' | 'failed' | 'old report <year>').
 */
export async function loadTxOfficers(entry, ctx = {}) {
  const url = entry.url;
  let page = typeof ctx.render === 'function' ? null : cacheGet('register-tx-pir', url, 60); // injected renderer (tests): no cache
  if (!page) {
    if (ctx.offline || process.env.LENDER_OFFLINE === '1') { if (!ctx.render) return { ok: false, why: 'offline' }; }
    try {
      let html;
      if (typeof ctx.render === 'function') html = (await ctx.render(url))?.html;
      else {
        await rateLimit('comptroller.texas.gov', 4000);
        const { renderPage } = await import('../../../browser.js');
        html = (await renderPage(url, 30000))?.html;
      }
      if (!html) return { ok: false, why: 'failed' };
      if (BLOCK.test(html.slice(0, 4000))) return { ok: false, why: 'blocked' };
      page = parseTxDetail(html);
      if (!page) return { ok: false, why: 'failed' };
      if (typeof ctx.render !== 'function') cacheSet('register-tx-pir', url, page);
    } catch (e) {
      return { ok: false, why: `failed (${String(e.message || e).slice(0, 60)})` };
    }
  }
  entry.officersPending = false;
  if (page.agent) entry.agent = { name: page.agent, address: '' };
  entry.reportYear = page.year;
  // An old report may list people who left long ago.
  const thisYear = new Date().getFullYear();
  if (page.year && page.year < thisYear - 4) return { ok: false, why: `old report ${page.year}` };
  entry.officers = page.officers;
  return { ok: true };
}
