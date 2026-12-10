// Private Lender Link (privatelenderlink.com): region pages per state / metro with
// - Top 10 lenders by loan count, last 12 months (Elementix data)
// - Top 20 lenders by loan count, past quarter (Forecasa data, recorded loans)
// - "Local lenders" (based in the state), lender cards (platform members), funded deals per county
// and one profile page per member lender (website, phone, address).
// robots.txt only blocks /wp-admin/ (checked by the fetcher).
import * as cheerio from 'cheerio';
import { stateFrom, stateInText } from './states.js';
import { productsFromText } from './products.js';

export const PLL_BASE = 'https://privatelenderlink.com';
const SOURCE = 'privatelenderlink';

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const num = (s) => { const v = Number(String(s || '').replace(/[^0-9.]/g, '')); return Number.isFinite(v) && /\d/.test(String(s)) ? v : null; };
const profileHref = (h) => { if (!h) return null; try { const u = new URL(h, PLL_BASE); return /\/profile\//.test(u.pathname) ? `${u.origin}${u.pathname}` : null; } catch { return null; } };
const titleCase = (s) => (/[A-Z]/.test(s) ? s : s.replace(/\b([a-z])/g, (m) => m.toUpperCase()).replace(/\b(Llc|Lp|Inc)\b/g, (m) => m.toUpperCase()));

/** Region page URL for a state and loan kind ('hard-money' | 'private-money' | 'residential-long-term-rental' ...). */
export const pllStateUrl = (st, kind = 'hard-money') => `${PLL_BASE}/region/usa/${st.slug}/${kind}-${st.slug}-usa/`;

function kindOf(title) {
  if (/dscr|rental/i.test(title)) return 'dscr';
  if (/private/i.test(title)) return 'private_money';
  return 'hard_money';
}

/** Parse a region page into top lists, local lenders, lender cards, funded deals and metro links. */
export function parsePllRegion(html, url) {
  const $ = cheerio.load(html);
  const topLists = [];
  $('h2').each((_, h) => {
    const title = clean($(h).text());
    if (!/^Top \d+ .*Lenders/i.test(title)) return;
    const box = $(h).parent();
    const intro = clean(box.find('p').first().text());
    const isQuarter = /past quarter/i.test(title);
    const range = intro.match(/from\s+([A-Z][a-z]+ \d{4})\s+to\s+([A-Z][a-z]+ \d{4})/);
    const period = isQuarter ? (range ? `${range[1]} – ${range[2]}` : 'past quarter') : '12 months';
    const data = /forecasa/i.test(box.text()) && isQuarter ? 'forecasa' : (/elementix/i.test(box.text()) ? 'elementix' : 'unknown');
    const scope = clean((title.match(/in ([A-Z][a-zA-Z .]+?)(?: by| for|\s*\()/) || title.match(/^Top \d+ ([A-Z][a-zA-Z .]+?) (?:Hard|Private|DSCR)/) || [])[1] || '');
    const rows = [];
    box.find('tbody tr').each((_, tr) => {
      const tds = $(tr).find('td');
      const name = titleCase(clean(tds.eq(0).text()));
      if (!name) return;
      rows.push({ name, loans: num(tds.eq(1).text()), volume: clean(tds.eq(2).text()) || null, profileUrl: profileHref(tds.eq(0).find('a').attr('href')) });
    });
    box.find('ol > li').each((_, li) => {
      const t = clean($(li).text());
      const m = t.match(/^(.*?)\s+funded\s+([\d,]+)\s+loans/i);
      if (!m) return;
      const full = clean(m[1]);
      const paren = full.match(/^(.*?)\s*\((.+)\)$/);
      rows.push({ name: paren ? paren[1] : full, alias: paren ? paren[2] : null, loans: num(m[2]), profileUrl: profileHref($(li).find('a').attr('href')) });
    });
    if (rows.length) topLists.push({ title, kind: kindOf(title), period, data, scope, rows });
  });

  const localLenders = [];
  $('#local-lenders li').each((_, li) => {
    const a = $(li).find('a').first();
    const name = clean(a.text());
    if (!name) return;
    const after = clean($(li).text()).slice(name.length);
    const loc = (after.match(/^\s*\|\s*([^|]+?,\s*[A-Z]{2})\b/) || [])[1] || null;
    localLenders.push({ name, profileUrl: profileHref(a.attr('href')), location: loc, description: clean(after.replace(/^\s*\|\s*[^|]+?,\s*[A-Z]{2}\b/, '')) });
  });

  const cards = [];
  $('a.lender-card').each((_, a) => {
    const name = clean($(a).find('.card-title').first().text());
    if (name) cards.push({ name, profileUrl: profileHref($(a).attr('href')), description: clean($(a).find('.lender-description').text()) });
  });

  const fundedTitle = clean($('#funded-deals h2').first().text());
  const county = (fundedTitle.match(/in (.+? County)$/i) || [])[1] || null;
  const deals = [];
  $('#funded-deals .transaction-card').each((_, c) => {
    const name = clean($(c).find('.card-title').first().text());
    const location = clean($(c).find('.transaction__location').text());
    const amount = clean($(c).find('.card-title.color-green').text());
    const prof = profileHref($(c).parent().find('a[href*="/profile/"]').attr('href'));
    if (name) deals.push({ name, location, amount, profileUrl: prof, county });
  });

  const metros = [];
  $('#metros a[href]').each((_, a) => { metros.push({ url: new URL($(a).attr('href'), PLL_BASE).toString(), label: clean($(a).text()) }); });
  return { topLists, localLenders, cards, deals, county, metros };
}

/** Parse a lender profile page: website, phone, address, description, loan types. */
export function parsePllProfile(html, url) {
  const $ = cheerio.load(html);
  let ld = null;
  try {
    const g = JSON.parse($('#pll-lender-schema-graph-jsonld').text() || '{}')['@graph'] || [];
    ld = g.find((n) => /FinancialService|Organization/.test([].concat(n['@type']).join(' '))) || null;
  } catch { /* no JSON-LD */ }
  let website = $('a[aria-label="Website"]').attr('href') || null;
  if (website) {
    try { const u = new URL(website); for (const k of [...u.searchParams.keys()]) if (/^utm_/i.test(k)) u.searchParams.delete(k); website = u.toString(); } catch { website = null; }
  }
  const phone = ($('a[href^="tel:"]').first().attr('href') || '').replace(/^tel:/, '').trim() || null;
  const metaDesc = $('meta[name="description"]').attr('content') || '';
  const description = clean(ld?.description || metaDesc);
  const props = Object.fromEntries((ld?.additionalProperty || []).map((p) => [p.name, p.value]));
  const addr = ld?.address || {};
  const city = clean(addr.addressLocality) || null;
  // HQ state: "based in Jupiter, Florida" / "in Jupiter, Florida" in the description.
  let state = null;
  if (city) {
    const re = new RegExp(city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ',\\s*([A-Z][a-zA-Z]+(?: [A-Z][a-zA-Z]+)?)');
    const m = (metaDesc + ' ' + description).match(re);
    state = m ? stateFrom(m[1])?.abbr || null : null;
  }
  return {
    name: clean(ld?.name || $('meta[property="og:title"]').attr('content')) || null,
    url,
    website,
    phone,
    hq: { city, state, address: [addr.streetAddress, city, addr.postalCode].filter(Boolean).join(', ') || null },
    description,
    loanTypes: props['Loan Types'] || null,
    geographicFocus: props['Geographic Focus'] || null,
    loanAmounts: props['Loan Amounts'] || null,
  };
}

function metroMatches(metro, counties) {
  if (!counties?.length) return true;
  const hay = (metro.url + ' ' + metro.label).toLowerCase();
  return counties.some((c) => String(c).toLowerCase().replace(/\bcounty\b/g, '').split(/[^a-z]+/).filter((t) => t.length >= 4).some((t) => hay.includes(t)));
}

/**
 * Yields raw lender entries for the given states.
 * kinds: region page kinds per state; metros: also read metro hard-money pages (funded deals by county);
 * profiles: fetch member profile pages (website, phone, HQ) for every member seen (cap maxProfiles).
 */
export async function* discoverPll({ states, counties = [], fetcher, log, kinds = ['hard-money', 'private-money', 'residential-long-term-rental'], metros = true, profiles = true, maxProfiles = 200 }) {
  const members = new Map(); // profileUrl -> [{ url, detail }]
  const addMember = (purl, url, detail) => { if (!purl) return; if (!members.has(purl)) members.set(purl, []); members.get(purl).push({ url, detail }); };

  for (const st of states) {
    let metroLinks = [];
    for (const kind of kinds) {
      const url = pllStateUrl(st, kind);
      const page = await fetcher.get(url);
      if (!page) { log?.(`privatelenderlink: no ${kind} page for ${st.abbr}`); continue; }
      const r = parsePllRegion(page.html, url);
      if (kind === 'hard-money') metroLinks = r.metros;
      log?.(`privatelenderlink: ${st.abbr} ${kind} → ${r.topLists.reduce((n, l) => n + l.rows.length, 0)} ranked, ${r.localLenders.length} local, ${r.cards.length} members`);
      for (const list of r.topLists) {
        for (const row of list.rows) {
          const detail = `${row.loans} loans ${list.period} in ${list.scope || st.name} (${list.kind.replace('_', ' ')}, ${list.data} data)`;
          yield {
            company: row.name,
            aliases: row.alias ? [row.alias] : [],
            sourceProfileUrl: row.profileUrl,
            discoveredFrom: { source: SOURCE, url, detail },
            activity: row.loans != null ? { loans: row.loans, period: list.period, source: SOURCE, url, scope: `${list.scope || st.name} (${list.data})`, state: st.abbr } : null,
            products: [list.kind === 'dscr' ? 'dscr' : 'hard_money'],
            regionState: st.abbr,
          };
          addMember(row.profileUrl, url, detail);
        }
      }
      for (const l of r.localLenders) {
        const detail = `local ${st.name} lender${l.location ? ' (' + l.location + ')' : ''}`;
        yield {
          company: l.name,
          sourceProfileUrl: l.profileUrl,
          hq: l.location ? { city: l.location.split(',')[0].trim(), state: stateInText(l.location) } : undefined,
          discoveredFrom: { source: SOURCE, url, detail },
          products: productsFromText(l.description),
          regionState: st.abbr,
        };
        addMember(l.profileUrl, url, detail);
      }
      for (const c of r.cards) addMember(c.profileUrl, url, `member lender listed for ${st.name}`);
    }
    if (!metros) continue;
    for (const m of metroLinks.filter((x) => metroMatches(x, counties))) {
      const page = await fetcher.get(m.url);
      if (!page) continue;
      const r = parsePllRegion(page.html, m.url);
      for (const d of r.deals) {
        const detail = `funded ${d.amount || 'a loan'} in ${d.location || m.label}${d.county ? ' (' + d.county + ')' : ''}`;
        yield { company: d.name, sourceProfileUrl: d.profileUrl, discoveredFrom: { source: SOURCE, url: m.url, detail }, regionState: st.abbr };
        addMember(d.profileUrl, m.url, detail);
      }
    }
  }
  if (!profiles) return;
  let n = 0;
  for (const [purl, refs] of members) {
    if (n++ >= maxProfiles) { log?.(`privatelenderlink: profile cap ${maxProfiles} reached`); break; }
    const p = await fetcher.get(purl);
    if (!p) continue;
    const prof = parsePllProfile(p.html, purl);
    if (!prof.name) continue;
    yield {
      company: prof.name,
      website: prof.website,
      sourceProfileUrl: purl,
      phone: prof.phone ? { value: prof.phone, source: SOURCE, url: purl } : null,
      hq: prof.hq,
      discoveredFrom: { source: SOURCE, url: purl, detail: `member profile; ${refs[0].detail}`.slice(0, 200) },
      products: productsFromText(`${prof.loanTypes || ''} ${prof.description}`),
      description: prof.description,
      geographicFocus: prof.geographicFocus,
    };
  }
}
