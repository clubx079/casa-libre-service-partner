#!/usr/bin/env node
// Writes runs/<run>/leads.html: one self-contained page with every lender of a run and all its data
// (grade, owner, contacts with statuses, signals with evidence, sources, notes, raw record).
// Usage: node scripts/lender/html.js <run-name-or-folder>
import fs from 'node:fs';
import path from 'node:path';
import { findRunDir } from '../../src/lender/export.js';
import { researchCompleteness, ownerFamilies } from '../../src/lender/research.js';

const arg = process.argv[2];
if (!arg) { console.error('usage: node scripts/lender/html.js <run>'); process.exit(1); }
const dir = fs.existsSync(arg) ? arg : findRunDir(arg);
if (!dir) { console.error(`run not found: ${arg}`); process.exit(1); }
const leads = JSON.parse(fs.readFileSync(path.join(dir, 'leads.json'), 'utf8'));
const runName = path.basename(dir);
for (const l of leads) { if (!l.research) l.research = researchCompleteness(l); l.ownerFamilies = ownerFamilies(l); }
const data = JSON.stringify(leads).replace(/</g, '\\u003c');

const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Lender leads - ${runName}</title>
<style>
:root{--ink:#1d2433;--mut:#5b6577;--line:#d9e0ec;--navy:#0f2a4a;--bg:#f5f7fb}
*{box-sizing:border-box}body{margin:0;font-family:"Segoe UI",Arial,sans-serif;color:var(--ink);background:var(--bg);font-size:14px}
header{background:var(--navy);color:#fff;padding:16px 24px}header h1{margin:0;font-size:20px}header .s{opacity:.75;font-size:13px;margin-top:3px}
.kpis{display:flex;gap:10px;flex-wrap:wrap;padding:14px 24px 0}.kpi{background:#fff;border:1px solid var(--line);border-radius:8px;padding:8px 14px;min-width:120px}
.kpi b{display:block;font-size:20px;color:var(--navy)}.kpi span{font-size:12px;color:var(--mut)}
.bar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;padding:12px 24px}
.bar input,.bar select{padding:7px 10px;border:1px solid var(--line);border-radius:6px;font-size:13px;background:#fff}
.bar input{width:280px}.chip{border:1px solid var(--line);background:#fff;border-radius:16px;padding:5px 12px;cursor:pointer;font-size:13px}
.chip.on{background:var(--navy);color:#fff;border-color:var(--navy)}
.wrap{display:grid;grid-template-columns:minmax(0,1fr) 520px;gap:14px;padding:0 24px 24px;align-items:start}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid var(--line);border-radius:8px;overflow:hidden;font-size:13px}
th{background:#eef2f8;color:var(--navy);text-align:left;padding:7px 8px;position:sticky;top:0;cursor:pointer;white-space:nowrap;font-size:12px}
td{padding:7px 8px;border-top:1px solid var(--line);vertical-align:top}tr.row{cursor:pointer}tr.row:hover td{background:#f3f6fb}tr.sel td{background:#e7eef9!important}
.g{display:inline-block;width:22px;text-align:center;border-radius:4px;color:#fff;font-weight:700}.gA{background:#1d6b36}.gB{background:#b7791f}.gC{background:#8a97ad}
.st{display:inline-block;font-size:11px;padding:1px 6px;border-radius:8px;margin-left:4px;white-space:nowrap}
.verified,.confirmed,.yes{background:#e3f4e8;color:#1d6b36}.catch_all,.risky,.likely,.unsure{background:#fff4e0;color:#8a5a0c}
.guess,.unknown{background:#eef0f4;color:#5b6577}.invalid,.no{background:#fbe7e7;color:#a12a2a}
.mut{color:var(--mut)}.small{font-size:12px}
#detail{background:#fff;border:1px solid var(--line);border-radius:8px;padding:16px;position:sticky;top:10px;max-height:calc(100vh - 20px);overflow:auto}
#detail h2{margin:0 0 2px;font-size:18px;color:var(--navy)}#detail h3{font-size:13px;text-transform:uppercase;letter-spacing:.4px;color:var(--navy);margin:16px 0 6px;border-bottom:1px solid var(--line);padding-bottom:3px}
.kv{display:grid;grid-template-columns:140px 1fr;gap:3px 10px;font-size:13px}.kv div:nth-child(odd){color:var(--mut)}
ul{margin:4px 0 0 18px;padding:0}li{margin:2px 0}a{color:#1f4f8f;word-break:break-all}
.why{background:#f3f8f4;border-left:3px solid #1d6b36;padding:8px 10px;border-radius:0 6px 6px 0;font-size:13px}
.plus{color:#1d6b36}.minus{color:#a12a2a}.cap{color:#a12a2a;font-weight:600}
pre{background:#f5f7fb;border:1px solid var(--line);border-radius:6px;padding:8px;font-size:11px;max-height:360px;overflow:auto;white-space:pre-wrap;word-break:break-all}
button.raw{border:1px solid var(--line);background:#fff;border-radius:6px;padding:4px 10px;cursor:pointer;font-size:12px}
@media (max-width:1200px){.wrap{grid-template-columns:1fr}#detail{position:static;max-height:none}}
</style></head><body>
<header><h1>Lender leads</h1><div class="s">Run ${runName} - local file from the lead engine. Click a row to see all its data and sources.</div></header>
<div class="kpis" id="kpis"></div>
<div class="bar">
  <input id="q" placeholder="Search company, owner, website, state...">
  <span class="chip on" data-g="AB">A + B</span><span class="chip" data-g="A">A</span><span class="chip" data-g="B">B</span><span class="chip" data-g="C">C</span><span class="chip" data-g="ALL">All</span>
  <select id="ads"><option value="">Google Ads: any</option><option value="no">Not running</option><option value="yes">Running</option></select>
  <select id="own"><option value="">Owner: any</option><option value="confirmed">Owner confirmed</option><option value="found">Owner found</option></select>
  <span class="mut small" id="count"></span>
</div>
<div class="wrap"><div><table><thead><tr>
<th data-k="rank">#</th><th data-k="grade">Grade</th><th data-k="points">Pts</th><th data-k="company">Company</th><th data-k="owner">Owner</th>
<th>Phone</th><th>Email</th><th data-k="ads">Google Ads</th><th data-k="reviews">Reviews</th><th data-k="traffic">Traffic</th><th data-k="ccrank">Link rank</th><th data-k="research">Research</th><th data-k="loans">Loans</th><th data-k="last">Last loan</th><th data-k="state">HQ</th><th>Lends in</th>
</tr></thead><tbody id="tb"></tbody></table></div><div id="detail"><span class="mut">Select a lender on the left.</span></div></div>
<script>
const LEADS = ${data};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const link = (u, t) => u ? '<a href="' + esc(u) + '" target="_blank" rel="noopener">' + esc(t || u) + '</a>' : '';
const st = (s) => s ? '<span class="st ' + esc(s) + '">' + esc(String(s).replace('_', ' ')) + '</span>' : '';
const grade = (l) => l.score?.grade || '-';
const owner = (l) => l.decisionMaker;
const state = (l) => l.hq?.state || '';
const phoneOf = (l) => l.contacts?.owner?.phone?.value || l.contacts?.business?.phones?.[0]?.value || l.signals?.site?.phones?.[0]?.display || '';
const emailOf = (l) => {
  const o = l.contacts?.owner?.email;
  if (o && o.status === 'verified') return { v: o.value, s: 'verified', who: 'owner' };
  const b = (l.contacts?.business?.emails || []).find((e) => !['invalid', 'guess'].includes(e.status));
  return b ? { v: b.value, s: b.status, who: 'business' } : null;
};
const adsTxt = (l) => { const a = l.signals?.googleAds; if (!a || a.running == null) return ''; return a.running ? 'yes' : (a.recentlyRan ? 'stopped' : 'no'); };
const reviews = (l) => l.signals?.gbp ? (l.signals.gbp.reviews ?? 0) : null;
const loans = (l) => Number(l.activity?.loans) || 0;
let G = 'AB', sortK = 'rank', sortDir = 1, sel = null;

function kpis() {
  const c = { A: 0, B: 0, C: 0 }; LEADS.forEach((l) => { c[grade(l)] = (c[grade(l)] || 0) + 1; });
  const ab = LEADS.filter((l) => ['A', 'B'].includes(grade(l)));
  const items = [[LEADS.length, 'lenders checked'], [c.A || 0, 'grade A'], [c.B || 0, 'grade B'], [c.C || 0, 'grade C'],
    [ab.filter((l) => owner(l)).length + '/' + ab.length, 'A+B with owner'], [ab.filter((l) => owner(l)?.confirmed).length, 'A+B owner confirmed'],
    [ab.filter((l) => phoneOf(l)).length + '/' + ab.length, 'A+B with phone'], [LEADS.filter((l) => l.contacts?.owner?.email?.status === 'verified').length, 'owner emails verified']];
  document.getElementById('kpis').innerHTML = items.map(([b, s]) => '<div class="kpi"><b>' + esc(b) + '</b><span>' + esc(s) + '</span></div>').join('');
}
function val(l, k) {
  return { rank: l.rank ?? 999, grade: grade(l), points: -(l.score?.points ?? -999), company: (l.company || '').toLowerCase(), owner: (owner(l)?.name || '~').toLowerCase(),
    ads: adsTxt(l), reviews: reviews(l) ?? 9999, traffic: l.signals?.traffic?.tier || '~', ccrank: l.signals?.traffic?.ccRank ?? 9e9, research: -(l.research?.score ?? 0), loans: -loans(l), last: l.activity?.lastLoan ? -Date.parse(l.activity.lastLoan) : 9e15, state: state(l) || '~' }[k];
}
function render() {
  const q = document.getElementById('q').value.trim().toLowerCase();
  const ads = document.getElementById('ads').value, own = document.getElementById('own').value;
  let rows = LEADS.filter((l) => G === 'ALL' || G.includes(grade(l)));
  if (q) rows = rows.filter((l) => [l.company, l.website, owner(l)?.name, state(l), l.hq?.city, ...(l.lendsIn || []), ...(l.people || []).map((p) => p.name)].join(' ').toLowerCase().includes(q));
  if (ads) rows = rows.filter((l) => ads === 'yes' ? l.signals?.googleAds?.running === true : l.signals?.googleAds?.running === false);
  if (own) rows = rows.filter((l) => own === 'confirmed' ? owner(l)?.confirmed : owner(l));
  rows.sort((a, b) => { const x = val(a, sortK), y = val(b, sortK); return (x > y ? 1 : x < y ? -1 : 0) * sortDir; });
  document.getElementById('count').textContent = rows.length + ' shown';
  document.getElementById('tb').innerHTML = rows.map((l) => {
    const o = owner(l), e = emailOf(l), r = reviews(l);
    return '<tr class="row' + (sel === l.id ? ' sel' : '') + '" data-id="' + esc(l.id) + '">'
      + '<td>' + esc(l.rank ?? '') + '</td><td><span class="g g' + esc(grade(l)) + '">' + esc(grade(l)) + '</span></td><td>' + esc(l.score?.points ?? '') + '</td>'
      + '<td><b>' + esc(l.company) + '</b><div class="mut small">' + esc(l.domain || '') + '</div></td>'
      + '<td>' + (o ? esc(o.name) + (o.confirmed ? st('confirmed') : st('unsure')) + '<div class="mut small">' + esc(o.title || '') + '</div>' : '<span class="mut">-</span>') + '</td>'
      + '<td class="small">' + esc(phoneOf(l)) + (l.contacts?.owner?.phone ? st('owner') : '') + '</td>'
      + '<td class="small">' + (e ? esc(e.v) + st(e.who === 'owner' ? 'verified' : e.s) + (e.who === 'business' ? '<div class="mut small">business</div>' : '') : '<span class="mut">-</span>') + '</td>'
      + '<td>' + esc(adsTxt(l)) + '</td><td>' + (r == null ? '<span class="mut">-</span>' : esc(r) + (l.signals.gbp.rating ? ' <span class="mut small">(' + esc(l.signals.gbp.rating) + ')</span>' : '')) + '</td>'
      + '<td>' + esc(l.signals?.traffic?.tier || '') + '</td><td class="small" title="' + esc(l.signals?.traffic?.ccPercentile != null ? 'beats ' + l.signals.traffic.ccPercentile + '% of domains' : '') + '">' + esc(l.signals?.traffic?.ccRank ? l.signals.traffic.ccRank.toLocaleString('en-US') : (l.signals?.traffic?.ccInGraph === false ? 'not linked' : '')) + '</td><td class="small">' + esc(l.research?.score != null ? l.research.score + '%' : '') + '</td><td>' + (loans(l) || '') + '</td><td class="small">' + esc(l.activity?.lastLoan || '') + (l.activity?.last90 ? '<div class="mut">' + esc(l.activity.last90) + ' in 90d</div>' : '') + '</td><td class="small">' + esc([l.hq?.city, l.hq?.state].filter(Boolean).join(', ')) + '</td><td class="small">' + esc((l.lendsIn || []).join(' ')) + '</td></tr>';
  }).join('');
  document.querySelectorAll('tr.row').forEach((tr) => tr.onclick = () => { sel = tr.dataset.id; show(LEADS.find((l) => l.id === sel)); render(); });
}
function srcList(sources) { return (sources || []).map((s) => esc(s.source) + (s.detail ? ' - ' + esc(s.detail) : '') + (s.url ? ' ' + link(s.url, '[link]') : '')).join('<br>'); }
function kv(pairs) { return '<div class="kv">' + pairs.filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => '<div>' + esc(k) + '</div><div>' + v + '</div>').join('') + '</div>'; }
function show(l) {
  if (!l) return;
  const s = l.signals || {}, o = owner(l), c = l.contacts || {};
  let h = '<h2>' + esc(l.company) + '</h2><div class="mut small">' + link(l.website) + ' &nbsp; ' + esc([l.hq?.city, state(l)].filter(Boolean).join(', ')) + '</div>';
  h += '<div style="margin-top:8px"><span class="g g' + esc(grade(l)) + '">' + esc(grade(l)) + '</span> <b>' + esc(l.score?.points) + ' points</b> &nbsp; rank ' + esc(l.rank ?? '-') + '</div>';
  if (l.score?.whyFit) h += '<h3>Why they fit</h3><div class="why">' + esc(l.score.whyFit) + '</div>';
  h += '<h3>Owner / decision maker</h3>' + (o ? kv([['Name', '<b>' + esc(o.name) + '</b>' + (o.confirmed ? st('confirmed') : st('unsure'))], ['Title', esc(o.title)], ['Sources', srcList(o.sources)],
    ['LinkedIn', l.linkedin?.owner ? link(l.linkedin.owner.url) + st(l.linkedin.owner.confidence) + ' <span class="mut small">via ' + esc(l.linkedin.owner.source) + '</span>' : '']]) : '<div class="mut">Not found (left blank rather than guessed).</div>');
  if ((l.people || []).length) h += '<div class="small" style="margin-top:6px"><b>All people seen</b><ul>' + l.people.map((p) => '<li>' + esc(p.name) + (p.title ? ' - ' + esc(p.title) : '') + '<div class="mut">' + srcList(p.sources) + '</div></li>').join('') + '</ul></div>';
  const oe = c.owner?.email, op = c.owner?.phone;
  h += '<h3>Contacts</h3>' + kv([
    ['Owner email', oe ? esc(oe.value) + st(oe.status) + ' <span class="mut small">' + esc(oe.source || '') + '</span>' + (oe.url ? ' ' + link(oe.url, '[link]') : '') : ''],
    ['Owner phone', op ? esc(op.value) + ' <span class="mut small">' + esc(op.source || '') + '</span>' + (op.url ? ' ' + link(op.url, '[link]') : '') : ''],
    ['Business phones', (c.business?.phones || []).map((p) => esc(p.value) + ' <span class="mut small">' + esc(p.type || '') + '</span> ' + link(p.url, '[link]')).join('<br>')],
    ['Business emails', (c.business?.emails || []).map((e) => esc(e.value) + st(e.status) + (e.generic ? ' <span class="mut small">generic</span>' : '') + ' ' + link(e.url, '[link]')).join('<br>')],
    ['WhatsApp', (c.business?.whatsapp || []).map((w) => esc(w.value || w.e164 || w)).join(', ')],
    ['Company LinkedIn', l.linkedin?.company ? link(l.linkedin.company.url) + st(l.linkedin.company.confidence) : ''],
    ['Socials', Object.entries(l.socials || {}).filter(([, v]) => v).map(([k, v]) => esc(k) + ': ' + link(v)).join('<br>')],
  ]);
  const a = s.googleAds || {}, g = s.gbp, t = s.traffic || {}, si = s.site || {}, tg = s.tags || {};
  const rs = l.research || {};
  h += '<h3>Research completeness</h3>' + kv([
    ['Score', '<b>' + esc(rs.score ?? '-') + '%</b>' + ((l.ownerFamilies || []).length ? ' <span class="mut small">owner confirmed by: ' + esc(l.ownerFamilies.join(', ')) + '</span>' : '')],
    ['Missing', esc((rs.missing || []).join('; '))],
  ]);
  h += '<h3>Marketing signals</h3>' + kv([
    ['Google Ads', (a.running == null ? 'unknown' : a.running ? '<b>running</b>' : a.recentlyRan ? 'stopped' : 'not running') + (a.adCount != null ? ' (' + esc(a.adCount) + ' ads' + (a.lastShown ? ', last ' + esc(a.lastShown) : '') + ')' : '') + '<div class="mut small">' + esc(a.evidence || '') + ' ' + link(a.url, '[Transparency Center]') + '</div>'],
    ['Google profile', g ? esc(g.name) + ' - ' + esc(g.rating ?? '-') + ' stars, ' + esc(g.reviews ?? 0) + ' reviews' + (g.category ? ' <span class="mut small">' + esc(g.category) + '</span>' : '') + '<div class="mut small">' + esc(g.address || '') + ' ' + link(g.url, '[Maps]') + ' match: ' + esc(g.match || '') + '</div>' : (s.gbpChecked ? 'no matching profile found' : 'not checked')],
    ['Traffic tier', '<b>' + esc(t.tier || '-') + '</b> <span class="mut small">(no visit count: no free source counts visits for small sites)</span>'],
    ['Link rank (Common Crawl)', t.ccRank ? esc(t.ccRank.toLocaleString('en-US')) + ' of ' + esc((t.ccDomains || 0).toLocaleString('en-US')) + ' domains' + (t.ccPercentile != null ? ' (top ' + esc(Math.round((100 - t.ccPercentile) * 10) / 10) + '%)' : '') + ' <span class="mut small">how well other sites link to it, not visits</span>' : (t.ccInGraph === false ? 'no crawled site links to it' : '')],
    ['Grok traffic estimate', t.grokEstimate ? esc(t.grokEstimate.monthlyVisits3mAvg) + ' visits/month (3-month avg, estimate) ' + link(t.grokEstimate.url, '[source]') : ''],
    ['Tranco rank', t.trancoRank ? esc(t.trancoRank) + ' of the top 1M sites worldwide' : (t.tier ? 'not in the top 1M sites' : '')],
    ['Archived days (12 mo)', t.waybackDays12m != null ? esc(t.waybackDays12m) + ' days the Wayback Machine saved the homepage' + (t.waybackDays3m != null ? ', ' + esc(t.waybackDays3m) + ' in the last 3 months, active ' + esc(t.waybackMonths12m ?? 0) + ' of 12 months' : '') : ''],
    ['Sitemap / blog', t.sitemapUrls != null ? esc(t.sitemapUrls) + ' pages, ' + esc(t.blogPosts ?? 0) + ' blog posts' + (t.latestBlogPost ? ', newest ' + esc(t.latestBlogPost) : '') : ''],
    ['Online since', [t.onlineSince && ('first archived ' + esc(t.onlineSince)), t.domainRegistered && ('domain registered ' + esc(t.domainRegistered))].filter(Boolean).join(', ')],
    ['Traffic sources', (t.urls || []).map((u) => link(u, '[' + new URL(u).hostname.replace(/^www[.]/, '') + ']')).join(' ')],
    ['Website', [si.platform && esc(si.platform), si.https === false && 'no SSL', si.mobileViewport === false && 'not mobile-ready', si.hasForm === false && 'no form', si.hasPhone === false && 'no phone', si.copyrightYear && ('copyright ' + esc(si.copyrightYear))].filter(Boolean).join(', ') + ((si.issues || []).length ? '<div class="mut small">' + esc(si.issues.join('; ')) + '</div>' : '')],
    ['Tags', esc(tg.evidence || '')],
  ]);
  h += '<h3>Lending activity and type</h3>' + kv([
    ['Type', esc(l.type) + (l.typeEvidence?.confidence != null ? ' <span class="mut small">confidence ' + esc(l.typeEvidence.confidence) + '</span>' : '') + (l.typeEvidence?.url ? ' ' + link(l.typeEvidence.url, '[evidence]') : '')],
    ['Type reasons', (l.typeEvidence?.reasons || []).map(esc).join('<br>')],
    ['Products', (l.products || []).map(esc).join(', ')],
    ['Last recorded loan', l.activity?.lastLoan ? esc(l.activity.lastLoan) + (l.activity.daysSinceLastLoan != null ? ' (' + esc(l.activity.daysSinceLastLoan) + ' days ago)' : '') + (l.activity.last90 != null ? ', ' + esc(l.activity.last90) + ' loans in the last 90 days' : '') : ''],
    ['Headquarters', esc(l.hq?.address || [l.hq?.city, l.hq?.state].filter(Boolean).join(', ')) + (l.hq?.source ? ' <span class="mut small">from ' + esc(l.hq.source) + '</span>' : '')],
    ['Lends in', (l.lendsIn || []).map(esc).join(', ')],
    ['Recorded loans', l.activity ? esc(l.activity.loans) + ' in ' + esc(l.activity.period || '') + ' (' + esc(l.activity.scope || l.activity.source || '') + ') ' + link(l.activity.url, '[source]') : ''],
    ['By region', (l.activity?.byRegion || []).map((r) => esc(r.detail || (r.loans + ' loans ' + (r.scope || '')))).join('<br>')],
  ]);
  h += '<h3>Score reasons</h3><ul class="small">' + (l.score?.reasons || []).map((r) => '<li class="' + (/^\\+/.test(r) ? 'plus' : /^-/.test(r) ? 'minus' : /^C:/.test(r) ? 'cap' : '') + '">' + esc(r) + '</li>').join('') + '</ul>';
  h += '<h3>Found in</h3><ul class="small">' + (l.discoveredFrom || []).map((d) => '<li>' + esc(d.source) + (d.detail ? ' - ' + esc(d.detail) : '') + ' ' + link(d.url, '[link]') + '</li>').join('') + '</ul>';
  if ((l.notes || []).length) h += '<h3>Notes</h3><ul class="small mut">' + l.notes.map((n) => '<li>' + esc(n) + '</li>').join('') + '</ul>';
  h += '<h3>Raw record</h3><button class="raw" onclick="this.nextElementSibling.style.display=this.nextElementSibling.style.display===\\'none\\'?\\'block\\':\\'none\\'">Show / hide all fields</button><pre style="display:none">' + esc(JSON.stringify(l, null, 2)) + '</pre>';
  document.getElementById('detail').innerHTML = h;
}
document.getElementById('q').oninput = render; document.getElementById('ads').onchange = render; document.getElementById('own').onchange = render;
document.querySelectorAll('.chip').forEach((c) => c.onclick = () => { G = c.dataset.g; document.querySelectorAll('.chip').forEach((x) => x.classList.toggle('on', x === c)); render(); });
document.querySelectorAll('th[data-k]').forEach((th) => th.onclick = () => { const k = th.dataset.k; sortDir = sortK === k ? -sortDir : 1; sortK = k; render(); });
kpis(); render();
const first = LEADS.find((l) => ['A', 'B'].includes(grade(l))); if (first) { sel = first.id; show(first); render(); }
</script></body></html>`;

const out = path.join(dir, 'leads.html');
fs.writeFileSync(out, html);
console.log(out);
