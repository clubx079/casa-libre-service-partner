// California Department of Real Estate: public list of "Multi-Lender / Threshold Brokers"
// (secure.dre.ca.gov/PublicASP/MultiLenderThresholdBrokers.asp), ~320 brokers that arrange private money loans
// above the state's volume threshold (B&P Code 10232 / 10238) and must report that volume to the DRE.
// Government data, one page. Being on it is license-status activity evidence: current volume, but not a
// dated loan (report §3.3 #3, weaker than a funded deal or a recorded-loan count). The page has no robots.txt.
import * as cheerio from 'cheerio';
import { hqFrom } from './directoryUtil.js';

export const DRE_LIST_URL = 'https://secure.dre.ca.gov/PublicASP/MultiLenderThresholdBrokers.asp';
export const SOURCE = 'ca_dre';
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/**
 * Address cell -> { street, city, state, zip }. The page separates the lines with a bare carriage return
 * ("1016 SWEET PEA PL<CR>ROSEVILLE, CA 95747", "1085 TASMAN DR<CR>SPC 797<CR>SUNNYVALE, CA 94089"); the last line
 * is "CITY, ST ZIP". Without line breaks the city is left empty (never guessed).
 */
export function splitDreAddress(text) {
  const lines = String(text || '').split(/[\r\n]+/).map(clean).filter(Boolean);
  const title = (s) => s && s.toLowerCase().replace(/\b([a-z])/g, (x) => x.toUpperCase());
  const last = lines[lines.length - 1] || '';
  const m = last.match(/^(?:(.*?),\s*)?([A-Za-z]{2})\s+(\d{5})(?:-\d{4})?$/);
  if (!m) return { street: null, city: null, state: null, zip: null, raw: lines.join(', ') || null };
  const multi = lines.length > 1;
  return {
    street: title(multi ? lines.slice(0, -1).join(', ') : m[1] || null),
    city: multi && m[1] ? title(m[1]) : null,
    state: m[2].toUpperCase(),
    zip: m[3],
    raw: lines.join(', '),
  };
}

/** "Arrabaca, Kevin John" (an individual licensee, no company) */
const isPersonName = (n) => /^[A-Z][A-Za-z'-]+,\s+[A-Z][a-z]+/.test(n) && !/\b(inc|llc|corp|corporation|company|co|lp|ltd|group|capital|fund|lending|financial|mortgage|investments?)\b/i.test(n);

/** List page -> [{ name, license, licenseUrl, hq, type, person }] */
export function parseDreList(html) {
  const $ = cheerio.load(html);
  const out = [];
  $('table#sortabletable tr').each((_, tr) => {
    const td = $(tr).find('td');
    if (td.length < 4) return;
    const name = clean(td.eq(0).text());
    if (!name) return;
    const a = td.eq(1).find('a').first();
    const addr = splitDreAddress(td.eq(2).text());
    out.push({
      name,
      license: clean(a.text() || td.eq(1).text()) || null,
      licenseUrl: a.attr('href') || null,
      hq: addr.state ? { ...hqFrom({ street: addr.street, city: addr.city, state: addr.state, zip: addr.zip }), ...(addr.city ? {} : { address: addr.raw }) } : null,
      type: clean(td.eq(3).text()) || null,
      person: isPersonName(name),
    });
  });
  return out;
}

/** License-status activity evidence for one listed broker. */
export function dreEvidence(b) {
  return {
    kind: 'license_status', source: SOURCE, url: DRE_LIST_URL, date: null,
    detail: `on the California DRE list of brokers arranging private money loans above the state threshold (${b.type || 'threshold'}; license ${b.license}). License status, not a dated loan.`,
    license: b.license, licenseUrl: b.licenseUrl,
  };
}

/** Yields raw entries for the listed firms (individual licensees are skipped: no company to call). California only. */
export async function* discoverCaDre({ states, fetcher, log, stats = {} }) {
  if (!states.some((s) => s.abbr === 'CA')) return;
  const page = await fetcher.get(DRE_LIST_URL, { ttlDays: 14 });
  if (!page) { stats.failed = true; log?.('ca_dre: list page did not load'); return; }
  const rows = parseDreList(page.html);
  const firms = rows.filter((r) => !r.person);
  stats.listed = rows.length; stats.individuals = rows.length - firms.length;
  log?.(`ca_dre: ${rows.length} threshold / multi-lender brokers listed, ${firms.length} firms (${rows.length - firms.length} individual licensees skipped)`);
  for (const b of firms) {
    yield {
      company: b.name,
      hq: b.hq || undefined,
      discoveredFrom: { source: SOURCE, url: DRE_LIST_URL, detail: `California DRE ${b.type || 'threshold'} broker, license ${b.license}${b.hq?.city ? `, ${b.hq.city}` : ''}` },
      activityEvidence: [dreEvidence(b)],
      licenses: [{ authority: 'California DRE', license: b.license, url: b.licenseUrl, type: b.type }],
      regionState: 'CA',
    };
  }
}
