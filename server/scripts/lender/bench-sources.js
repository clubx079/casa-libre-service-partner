// Coverage bench for the discovery sources added from Hamza's research (HardMoneyHome, Lenderly, PrivateLenderLink
// funded deals, California DRE threshold brokers, REI-club vendor pages) against his hand-built lender list.
// Uses the polite cached fetcher (robots.txt obeyed, pages cached in server/cache/lender-src); the first run reads
// ~1,500 directory pages (about an hour), later runs answer from the cache. No search, no LLM, no database.
//
// Usage: node scripts/lender/bench-sources.js --csv L:/claude-scratchpad/hamza/master-2026-12-10.csv
//          [--missing L:/claude-scratchpad/hamza/missing-good.txt] [--sources hardmoneyhome,lenderly,pll_deals,ca_dre,reiclubs]
//          [--cache-only] [--json out.json]
// Reports, for Hamza's fit 4-5 leads: how many the new sources surface (by website domain or phone; name + state
// counted apart), how many of the ones our last run missed, and how the directory website lookup does when given
// only his company name + state (right site / wrong site / none).
import fs from 'node:fs';
import { discoverLenders } from '../../src/lender/sources/index.js';
import { createFetcher } from '../../src/lender/sources/fetch.js';
import { createDirectoryLookup } from '../../src/lender/sources/directoryLookup.js';
import { rootDomainOf } from '../../src/lender/schema.js';
import { nameKey } from '../../src/lender/sources/index.js';

const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const flag = (name) => process.argv.includes(`--${name}`);
const NEW_SOURCES = ['hardmoneyhome', 'lenderly', 'pll_deals', 'ca_dre', 'reiclubs'];

function parseCsv(s) {
  const rows = []; let r = []; let f = ''; let q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ',') { r.push(f); f = ''; }
    else if (c === '\n') { r.push(f.replace(/\r$/, '')); rows.push(r); r = []; f = ''; }
    else f += c;
  }
  if (f || r.length) { r.push(f); rows.push(r); }
  const head = rows[0];
  return rows.slice(1).filter((x) => x.length > 5).map((x) => Object.fromEntries(head.map((k, i) => [k, x[i]])));
}
const dom = (u) => (u ? rootDomainOf(/^https?:/i.test(u) ? u : `https://${u}`) : null);
const phone = (p) => { const d = String(p || '').replace(/\D/g, ''); const t = d.length === 11 && d[0] === '1' ? d.slice(1) : d; return t.length === 10 ? t : null; };

const csvPath = arg('csv', 'L:/claude-scratchpad/hamza/master-2026-12-10.csv');
const hz = parseCsv(fs.readFileSync(csvPath, 'utf8'));
const good = hz.filter((l) => Number(l.fit_score) >= 4);
const missingIds = arg('missing') && fs.existsSync(arg('missing'))
  ? new Set(fs.readFileSync(arg('missing'), 'utf8').split(/\r?\n/).map((x) => x.split(' ')[0]).filter(Boolean)) : null;
const sources = (arg('sources') || NEW_SOURCES.join(',')).split(',');
const log = flag('quiet') ? () => {} : (m) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${m}`);

const baseFetcher = createFetcher({ namespace: 'lender-src', minIntervalMs: 1500, log });
const fetcher = flag('cache-only') ? { ...baseFetcher, get: (u, o = {}) => baseFetcher.get(u, { ...o, cacheOnly: true }) } : baseFetcher;
const stats = {};
const lenders = await discoverLenders({
  states: [], limit: 1e6, fetcher, log, sources, resolveWebsites: false, includeBlocked: true, stats,
  directoryLookup: true,
});

// Index what the sources surfaced (all lenders, blocked ones too, with their block reason).
const byDomain = new Map(); const byPhone = new Map(); const byName = new Map();
for (const l of lenders) {
  if (l.domain) byDomain.set(l.domain, l);
  for (const p of l.contacts?.business?.phones || []) { const k = phone(p.e164 || p.value); if (k) byPhone.set(k, l); }
  for (const n of [l.company, ...(l.discovery?.aliases || [])]) { const k = `${nameKey(n)}|${l.hq?.state || l.discovery?.regionState || ''}`; if (!byName.has(k)) byName.set(k, l); }
}
const srcOf = (l) => [...new Set(l.discoveredFrom.map((d) => d.source))].join('+');
const res = { good: good.length, surfaced: 0, byDomainOrPhone: 0, byNameStateOnly: 0, kept: 0, blocked: {}, bySource: {}, missedBefore: missingIds ? { total: 0, surfaced: 0 } : undefined, ids: [] };
for (const h of good) {
  const d = dom(h.website);
  let l = (d && byDomain.get(d)) || byPhone.get(phone(h.office_phone)) || byPhone.get(phone(h.direct_phone));
  let how = l ? 'domain/phone' : null;
  if (!l) { l = byName.get(`${nameKey(h.company)}|${h.hq_state}`); if (l) how = 'name+state'; }
  if (missingIds?.has(h.lead_id)) res.missedBefore.total++;
  if (!l) continue;
  res.surfaced++;
  if (how === 'domain/phone') res.byDomainOrPhone++; else res.byNameStateOnly++;
  if (l.blocked) res.blocked[l.blocked] = (res.blocked[l.blocked] || 0) + 1; else res.kept++;
  for (const s of new Set(l.discoveredFrom.map((x) => x.source))) res.bySource[s] = (res.bySource[s] || 0) + 1;
  if (missingIds?.has(h.lead_id)) res.missedBefore.surfaced++;
  res.ids.push(`${h.lead_id} ${h.company} -> ${l.company} [${srcOf(l)}] ${how}${l.blocked ? ` BLOCKED ${l.blocked}` : ''}`);
}

// Directory website lookup precision: give it only Hamza's name + HQ state, compare with his website.
const directory = createDirectoryLookup({ fetcher, log, cacheOnly: true });
const look = { asked: 0, right: 0, wrong: 0, none: 0, rejected: 0, wrongList: [] };
for (const h of good) {
  const d = dom(h.website);
  if (!d) continue;
  look.asked++;
  const r = await directory.lookup({ company: h.company, state: h.hq_state, city: h.hq_city });
  if (r.found) {
    if (r.found.domain === d) look.right++;
    else { look.wrong++; look.wrongList.push(`${h.lead_id} ${h.company} (${h.hq_state}): Hamza ${d}, directory ${r.found.domain} via ${r.found.source} "${r.found.name}" (${r.found.method})`); }
  } else if (r.rejected) look.rejected++;
  else look.none++;
}

const report = { sources, discover: { rawEntries: stats.rawEntries, bySource: stats.bySource, candidates: stats.candidates, returned: stats.returned, blocked: stats.blocked, websiteFromDirectory: stats.websiteFromDirectory || 0, dealsMatched: stats.dealsMatched || 0, websiteMissing: stats.websiteMissing, fetch: stats.fetch, sourceNotes: stats.sources }, hamzaGood: res, directoryLookup: { ...look, directory: directory.info() } };
if (arg('json')) fs.writeFileSync(arg('json'), JSON.stringify(report, null, 2));
const { ids, ...summary } = res;
console.log(JSON.stringify({ ...report, hamzaGood: summary }, null, 2));
if (flag('list')) console.log(ids.join('\n'));
process.exit(0);
