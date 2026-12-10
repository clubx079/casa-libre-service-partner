// State business-register officers through bizprofile.net, a free public mirror of the official indexes of
// Florida (Sunbiz), California (bizfile), Arizona, New York and Washington. The official FL/CA search pages sit
// behind Cloudflare browser challenges, so we read the mirror's detail pages (robots.txt allows them; /search is
// disallowed and never used). Detail URLs are /<state>/<city-slug>/<name-slug>.
import * as cheerio from 'cheerio';
import { cachedFetch } from '../cache.js';
import { cleanPersonName, isPersonName, expandRegisterTitle } from '../names.js';

export const BIZPROFILE_STATES = new Set(['FL', 'CA', 'AZ', 'NY', 'WA']);
const HOST = 'https://www.bizprofile.net';

export const slugify = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/&/g, ' ').replace(/['’.]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

const lines = ($, el) => $(el).html()?.split(/<br\s*\/?>/i).map((h) => cheerio.load(`<x>${h}</x>`)('x').text().replace(/\s+/g, ' ').trim()).filter(Boolean) || [];

/** Parse one bizprofile.net company page. Exported for tests. */
export function parseBizprofile(html, url = null) {
  const $ = cheerio.load(html);
  const info = {};
  $('table.info_list tr').each((_, tr) => {
    const tds = $(tr).find('td');
    if (tds.length >= 2) info[$(tds[0]).text().replace(/\s+/g, ' ').trim().toLowerCase()] = $(tds[1]).text().replace(/\s+/g, ' ').trim();
  });
  const out = {
    url,
    state: (url && url.match(/bizprofile\.net\/([a-z]{2})\//i)?.[1]?.toUpperCase()) || info.state || null,
    company: info['company name'] || $('h1').first().text().replace(/\s+/g, ' ').trim() || null,
    entityType: info['entity type'] || null,
    documentNumber: info['document number'] || null,
    status: info.status || null,
    filed: info['date filed'] || null,
    agency: info['governing agency'] || null,
    principalAddress: null,
    mailingAddress: null,
    agent: null,
    officers: [],
  };
  $('div.contact_item').each((_, box) => {
    const h = $(box).find('h3').first().text().replace(/\s+/g, ' ').trim().toLowerCase();
    if (/principal address/.test(h)) out.principalAddress = lines($, $(box).find('p').first()).join(', ');
    else if (/mailing address/.test(h)) out.mailingAddress = lines($, $(box).find('p').first()).join(', ');
    else if (/^agent$|registered agent/.test(h)) {
      const ls = lines($, $(box).find('p').first());
      const name = $(box).find('.reg-agent-link').first().text().replace(/\s+/g, ' ').trim();
      out.agent = { name: name || ls.find((l) => !/^individual$|^corporation$/i.test(l)) || null, address: ls.filter((l) => l !== name && !/^individual$|^corporation$/i.test(l)).join(', ') };
    } else if ($(box).find('p.contact_item_p').length) {
      $(box).find('p.contact_item_p').each((__, p) => {
        const title = $(p).find('u').first().text().replace(/\s+/g, ' ').trim();
        const rawName = $(p).find('.reg-agent-link').first().text().replace(/\s+/g, ' ').trim();
        const addr = lines($, p).filter((l) => l !== title && l !== rawName).join(', ');
        if (rawName) out.officers.push({ title: expandRegisterTitle(title), rawName, name: cleanPersonName(rawName), isPerson: isPersonName(cleanPersonName(rawName)), address: addr });
      });
    }
  });
  return out;
}

/** Candidate detail URLs for a company name in a state/city. */
export function candidateUrls(names, state, cities) {
  const st = String(state || '').toLowerCase();
  const out = [];
  for (const city of cities) {
    const c = slugify(city);
    if (!c) continue;
    for (const n of names) {
      const base = slugify(n);
      if (!base) continue;
      const hasSuffix = /-(llc|inc|corp|corporation|company|co|lp|ltd)$/.test(base);
      for (const s of hasSuffix ? [base] : [`${base}-llc`, `${base}-inc`, base]) {
        const u = `${HOST}/${st}/${c}/${s}`;
        if (!out.includes(u)) out.push(u);
      }
    }
  }
  return out;
}

/**
 * Find register entries for a lender. ctx: { names: [company names], cities: [city], state, search, fetch, maxFetch }
 * Returns parsed entries (unfiltered; the caller matches them to the lender).
 */
export async function lookupBizprofile(ctx) {
  const state = String(ctx.state || '').toUpperCase();
  if (!BIZPROFILE_STATES.has(state)) return [];
  const fetcher = ctx.fetch || cachedFetch;
  const urls = candidateUrls(ctx.names, state, ctx.cities).slice(0, ctx.maxFetch ?? 6);
  const entries = [];
  const seen = new Set();
  const read = async (u) => {
    if (seen.has(u)) return;
    seen.add(u);
    const r = await fetcher(u, { ns: 'register-bizprofile', minIntervalMs: 2500, maxAgeDays: 60, offline: ctx.offline });
    if (r.status === 200 && /info_list/.test(r.body)) entries.push(parseBizprofile(r.body, r.url || u));
  };
  for (const u of urls) {
    await read(u);
    if (entries.length) break;
  }
  // Not at a guessed URL (other city / other legal name): ask the search engine for the mirror's page.
  if (!entries.length && ctx.search) {
    const results = await ctx.search(`site:bizprofile.net "${ctx.names[0]}" ${state}`) || [];
    const hits = results.map((r) => r.url).filter((u) => new RegExp(`bizprofile\\.net/${state.toLowerCase()}/[^/]+/[^/?#]+$`, 'i').test(u || ''));
    for (const u of hits.slice(0, 3)) await read(u);
  }
  return entries;
}
