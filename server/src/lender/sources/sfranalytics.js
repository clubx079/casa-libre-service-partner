// SFR Analytics (sfranalytics.com/lenders): lenders ranked by RECORDED loans to real-estate investors
// (county mortgage recordings), per state and per metro, plus one profile page per lender.
// Best "actively lending" source. robots.txt allows /lenders (checked by the fetcher).
import { readPages } from './pageMemo.js';
import * as cheerio from 'cheerio';
import { stateFrom } from './states.js';

export const SFRA_BASE = 'https://sfranalytics.com';
const SOURCE = 'sfranalytics';

const num = (s) => {
  const v = Number(String(s || '').replace(/[^0-9.]/g, ''));
  return Number.isFinite(v) && String(s || '').match(/\d/) ? v : null;
};
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const abs = (href) => { try { return new URL(href, SFRA_BASE).toString(); } catch { return null; } };

/** Parse a state (/lenders/fl) or metro (/lenders/fl/miami-...) ranking page. */
export function parseSfraRanking(html, url) {
  const $ = cheerio.load(html);
  const text = clean($('main').text() || $('body').text());
  const h1 = clean($('h1').first().text());
  const isMetro = /\/lenders\/[a-z]{2}\/[^/]+/.test(new URL(url, SFRA_BASE).pathname);
  const dataThrough = (text.match(/Data through ([A-Za-z]+ \d{1,2}, \d{4})/) || [])[1] || null;
  // Region label: "Top Hard Money & Private Lenders in Miami, FL (2026)" / "Top Private Lenders in Florida"
  const region = clean((h1.match(/\bin (.+?)(?:\s*\(\d{4}\))?$/) || [])[1] || '') || null;
  const table = $('table').filter((_, t) => /lender/i.test($(t).find('thead').text())).first();
  const headers = table.find('thead th').map((_, th) => clean($(th).text()).toLowerCase()).get();
  const col = (re) => headers.findIndex((h) => re.test(h));
  const ix = {
    rank: col(/^rank/), name: col(/^lender/), type: col(/^type/), loans: col(/^loans/), volume: col(/^volume/),
    last90: col(/90 days/), borrowers: col(/^borrowers/), lastLoan: col(/last loan/),
  };
  const rows = [];
  table.find('tbody tr').each((_, tr) => {
    const tds = $(tr).find('td');
    const cell = (i) => (i >= 0 ? clean(tds.eq(i).text()) : null);
    const a = tds.eq(ix.name).find('a').first();
    const name = clean(a.text() || cell(ix.name));
    if (!name) return;
    rows.push({
      rank: num(cell(ix.rank)),
      name,
      profileUrl: a.attr('href') ? abs(a.attr('href')) : null,
      sfraType: cell(ix.type) || null,
      loans12: num(cell(ix.loans)),
      volume12: cell(ix.volume) || null,
      last90: ix.last90 >= 0 ? num(cell(ix.last90)) : null,
      borrowers: ix.borrowers >= 0 ? num(cell(ix.borrowers)) : null,
      lastLoan: ix.lastLoan >= 0 ? cell(ix.lastLoan) || null : null,
    });
  });
  const metros = [];
  $('a[href^="/lenders/"]').each((_, a) => {
    const href = $(a).attr('href');
    if (/^\/lenders\/[a-z]{2}\/[a-z0-9-]+$/.test(href)) {
      const u = abs(href);
      if (!metros.some((m) => m.url === u)) metros.push({ url: u, label: clean($(a).text()) });
    }
  });
  return { scope: isMetro ? 'metro' : 'state', region, dataThrough, rows, metros };
}

/** Parse a lender profile page (/lenders/<slug>). */
export function parseSfraProfile(html, url) {
  const $ = cheerio.load(html);
  const text = clean($('main').text() || $('body').text());
  const name = clean($('h1').first().text()).replace(/:\s*Investor Lending Activity$/i, '') || null;
  const m1 = text.match(/is an? ([a-z -]+?lender) active in (\d+) states?/i);
  const m2 = text.match(/In the last 12 months it recorded ([\d,]+) loans[^$]*?totaling (\$[\d.,]+[KMB]?)/i);
  const m3 = text.match(/most active states over the last 12 months (?:are|is) ([^.]+)\./i);
  const m4 = text.match(/([\d,]+) loans to ([\d,]+) borrowers since (\d{4})/i);
  const topStates = m3 ? m3[1].split(/,\s*|\s+and\s+/).map((s) => stateFrom(s.trim())?.abbr).filter(Boolean) : [];
  // Market names appear as plain text before "Top lenders in this metro →" links.
  const marketRe = /([A-Z][A-Za-z .'-]+(?:-[A-Z][A-Za-z .'-]+)*, [A-Z]{2}(?:-[A-Z]{2})*)([\d,]+) loans · (\$[\d.,]+[KMB]?)Top lenders in this metro/g;
  const markets = [];
  for (const m of text.matchAll(marketRe)) markets.push({ name: m[1].trim(), loans: num(m[2]), volume: m[3] });
  return {
    name,
    url,
    sfraType: m1 ? m1[1].toLowerCase() : null,
    statesActive: m1 ? Number(m1[2]) : null,
    loans12: m2 ? num(m2[1]) : null,
    volume12: m2 ? m2[2] : null,
    loansAll: m4 ? num(m4[1]) : null,
    borrowersAll: m4 ? num(m4[2]) : null,
    since: m4 ? m4[3] : null,
    topStates,
    markets,
  };
}

/** Profile URLs from /lenders/sitemap.xml. */
export function parseSfraSitemap(xml) {
  const urls = [...String(xml || '').matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());
  return {
    states: urls.filter((u) => /\/lenders\/[a-z]{2}$/.test(u)),
    metros: urls.filter((u) => /\/lenders\/[a-z]{2}\/[a-z0-9-]+$/.test(u)),
    profiles: urls.filter((u) => /\/lenders\/[a-z0-9-]{3,}$/.test(u) && !/\/lenders\/[a-z]{2}$/.test(u)),
  };
}

function metroMatches(metro, counties) {
  if (!counties?.length) return true;
  const hay = (metro.url + ' ' + metro.label).toLowerCase();
  return counties.some((c) => {
    const tokens = String(c).toLowerCase().replace(/\bcounty\b/g, '').split(/[^a-z]+/).filter((t) => t.length >= 3);
    return tokens.length && tokens.every((t) => hay.includes(t)) || tokens.some((t) => t.length >= 5 && hay.includes(t));
  });
}

function rowEntry(row, page, pageUrl, stateAbbr) {
  const scopeLabel = page.scope === 'metro' ? `${page.region || 'metro'} metro` : (page.region || stateAbbr);
  const bits = [`#${row.rank} in ${scopeLabel}: ${row.loans12} loans (12 mo)`];
  if (row.volume12) bits.push(row.volume12);
  if (row.last90 != null) bits.push(`${row.last90} in last 90 days`);
  if (row.lastLoan) bits.push(`last loan ${row.lastLoan}`);
  return {
    company: row.name,
    sourceProfileUrl: row.profileUrl,
    sfraType: row.sfraType,
    discoveredFrom: { source: SOURCE, url: pageUrl, detail: bits.join(', ') },
    activity: row.loans12 != null ? {
      loans: row.loans12,
      period: `12 months${page.dataThrough ? ' to ' + page.dataThrough : ''}`,
      source: SOURCE,
      url: pageUrl,
      scope: scopeLabel,
      state: stateAbbr,
      last90: row.last90,
      lastLoan: row.lastLoan,
      volume: row.volume12 || null,
    } : null,
    products: /hard money/i.test(row.sfraType || '') ? ['hard_money'] : [],
    regionState: stateAbbr,
  };
}

/**
 * Yields raw lender entries for the given states (state top-50 + metro top-50 pages).
 * profiles: 'none' | 'listed' (fetch the profile of every lender seen) | 'all' (every profile in the
 * sitemap, kept when its top states include a requested state).
 */
export async function* discoverSfra({ states, counties = [], fetcher, log, profiles = 'listed', maxProfiles = 2000, metros: metrosOpt = true }) {
  const seenProfiles = new Map();
  const wanted = new Set(states.map((s) => s.abbr));
  for (const st of states) {
    const url = `${SFRA_BASE}/lenders/${st.abbr.toLowerCase()}`;
    const page = await fetcher.get(url);
    if (!page) { log?.(`sfranalytics: no page for ${st.abbr}`); continue; }
    const parsed = parseSfraRanking(page.html, url);
    log?.(`sfranalytics: ${st.abbr} state ranking → ${parsed.rows.length} lenders, ${parsed.metros.length} metros`);
    for (const row of parsed.rows) {
      if (row.profileUrl) seenProfiles.set(row.profileUrl, row.name);
      yield rowEntry(row, parsed, url, st.abbr);
    }
    if (!metrosOpt) continue;
    for (const metro of parsed.metros.filter((m) => metroMatches(m, counties))) {
      const mp = await fetcher.get(metro.url);
      if (!mp) continue;
      const mparsed = parseSfraRanking(mp.html, metro.url);
      log?.(`sfranalytics: ${metro.label} → ${mparsed.rows.length} lenders`);
      for (const row of mparsed.rows) {
        if (row.profileUrl) seenProfiles.set(row.profileUrl, row.name);
        yield rowEntry(row, mparsed, metro.url, st.abbr);
      }
    }
  }
  if (profiles === 'none') return;
  let profileUrls = [...seenProfiles.keys()];
  if (profiles === 'all') {
    const sm = await fetcher.get(`${SFRA_BASE}/lenders/sitemap.xml`);
    if (sm) profileUrls = [...new Set([...profileUrls, ...parseSfraSitemap(sm.html).profiles])];
  }
  const urls = profileUrls.slice(0, maxProfiles);
  const read = await readPages({ urls, name: SOURCE, fetcher, parse: (html, u) => { const x = parseSfraProfile(html, u); return x.name ? x : null; }, ttlDays: 14, maxAgeDays: 30, log, label: 'profiles' });
  for (const [i, prof] of read.entries()) {
    const purl = urls[i];
    if (!prof) continue;
    const listed = seenProfiles.has(purl);
    if (!listed && !prof.topStates.some((s) => wanted.has(s))) continue;
    const detail = [
      prof.loans12 != null ? `${prof.loans12} loans (12 mo) nationally` : null,
      prof.statesActive != null ? `active in ${prof.statesActive} states` : null,
      prof.topStates.length ? `top states ${prof.topStates.join('/')}` : null,
      prof.markets[0] ? `largest market ${prof.markets[0].name}` : null,
    ].filter(Boolean).join(', ');
    yield {
      company: prof.name || seenProfiles.get(purl),
      sourceProfileUrl: purl,
      sfraType: prof.sfraType,
      discoveredFrom: { source: SOURCE, url: purl, detail },
      activity: prof.loans12 != null ? { loans: prof.loans12, period: '12 months', source: SOURCE, url: purl, scope: 'national' } : null,
      size: { statesActive: prof.statesActive, loans12National: prof.loans12, borrowersAll: prof.borrowersAll },
      topStates: prof.topStates,
      products: /hard money/i.test(prof.sfraType || '') ? ['hard_money'] : [],
      regionState: listed ? undefined : prof.topStates.find((s) => wanted.has(s)),
    };
  }
}
