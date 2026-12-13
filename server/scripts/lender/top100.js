// Keep only the N most complete leads in a workspace (backup first), then check those leads with DataForSEO
// (Google traffic, Google Ads keywords, top keywords) and MillionVerifier (owner + business emails).
//
//   node scripts/lender/top100.js --workspace <uuid> [--keep 100] [--apply] [--skip-delete] [--skip-check] [--resave-extras]
//        [--backup L:/path/backup.json] [--env-file ~/.secrets/leadfinder-db.env]
//
// Without --apply nothing is written or deleted and no paid API is called: it prints which leads would be kept.
// Order = the lead list's default order: most data points + confirmed facts first, then grade, then points.
// Keys: DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD from ~/.secrets/dataforseo.env, MILLIONVERIFIER_API_KEY from
// ~/.secrets/millionverifier.env (or the environment). Never printed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbEnv, parseEnvFile } from './dbEnv.js';
import { leadDbSettings, toLeadRow } from '../../src/lender/leadDb.js';
import { completeness, sortLeads } from '../../src/lender/leadView.js';

const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const has = (n) => args.includes(n);
const ws = flag('--workspace');
if (!ws) { console.error('usage: top100.js --workspace <uuid> [--keep 100] [--apply]'); process.exit(1); }
const keepN = Number(flag('--keep') || 100);
const apply = has('--apply');
for (const f of ['dataforseo.env', 'millionverifier.env']) {
  const p = path.join(os.homedir(), '.secrets', f);
  if (fs.existsSync(p)) for (const [k, v] of Object.entries(parseEnvFile(fs.readFileSync(p, 'utf8')))) if (!process.env[k]) process.env[k] = v;
}
const { lookupDataForSeo } = await import('../../src/lender/signals/dataforseo.js');
const { withRunSpend } = await import('../../src/paid/index.js');
const spend = { target: {} }; // limits: admin Paid APIs page
const { marketingSummary } = await import('../../src/lender/signals/marketing.js');
const { millionVerify, mvUsage } = await import('../../src/lender/contacts/verify.js');

const s = leadDbSettings(dbEnv(flag('--env-file')).env);
if (!s) { console.error('Lead Finder DB settings not found'); process.exit(1); }
const H = { apikey: s.key, Authorization: `Bearer ${s.key}` };
const call = async (p, { method = 'GET', body, prefer } = {}) => {
  const res = await fetch(`${s.url}/rest/v1/${p}`, { method, headers: { ...H, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(prefer ? { Prefer: prefer } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) { const e = new Error(`DB ${res.status}: ${text.slice(0, 200)}`); e.status = res.status; throw e; }
  return text ? JSON.parse(text) : null;
};
const W = `workspace_uuid=eq.${encodeURIComponent(ws)}`;
const inList = (ids) => encodeURIComponent(`(${ids.map((v) => `"${String(v).replace(/"/g, '\\"')}"`).join(',')})`);

const all = await call(`lender_leads?select=*&${W}&limit=20000`);
const ranked = sortLeads(all.filter((r) => !r.blocked), 'complete', 1);
const keep = ranked.slice(0, keepN);
const keepIds = new Set(keep.map((r) => r.id));
const drop = all.filter((r) => !keepIds.has(r.id));
const g = (rs, k) => rs.filter((r) => r.grade === k).length;
console.log(`${all.length} leads in the workspace; keep ${keep.length} (A ${g(keep, 'A')}, B ${g(keep, 'B')}, C ${g(keep, 'C')}), delete ${drop.length} (${drop.filter((r) => r.blocked).length} blocked)`);
const c = keep.map(completeness);
console.log(`kept leads: data points ${Math.min(...c.map((x) => x.have))}-${Math.max(...c.map((x) => x.have))} of 9; with owner email ${keep.filter((r) => r.owner_email).length}, owner phone ${keep.filter((r) => r.owner_phone).length}, owner confirmed ${keep.filter((r) => r.owner_confirmed).length}`);
const sales = drop.filter((r) => r.sales_status && r.sales_status !== 'new');
if (sales.length) console.log(`note: ${sales.length} leads to delete have a sales status set (they are in the backup)`);
if (!apply) {
  for (const r of keep.slice(0, 10)) console.log(`  keep ${r.grade} ${completeness(r).have}/9 ${r.company}`);
  console.log('dry run: nothing written, deleted or checked (add --apply)');
  process.exit(0);
}

// --resave-extras: fill visit_band / marketing / whatsapp from each stored record (no paid calls, nothing deleted)
if (has('--resave-extras')) {
  let n = 0; let states = 0; let tier = 0; let loanRows = 0; let pixelRows = 0;
  const AREA = { 316: 'KS', 262: 'WI', 602: 'AZ', 480: 'AZ', 623: 'AZ', 949: 'CA', 213: 'CA', 435: 'UT', 385: 'UT', 801: 'UT', 952: 'MN', 301: 'MD', 410: 'MD', 502: 'KY', 617: 'MA', 857: 'MA' };
  const areaState = (p) => { const d = String(p || '').replace(/\D/g, ''); const m = d.match(/^1?(\d{3})\d{7}$/); return m ? AREA[m[1]] || null : null; };
  for (const row of all) {
    const l = row.data && typeof row.data === 'object' ? row.data : null;
    if (!l) continue;
    const full = toLeadRow(l, { workspaceUuid: ws, jobId: row.job_id, runName: row.run_name, rank: row.rank });
    const body = { traffic_tier: full.traffic_tier ?? null, visit_band: full.visit_band ?? null, marketing: full.marketing ?? null, whatsapp: full.whatsapp ?? null };
    // No state saved: take it from the phone's US area code (only codes listed below; never guessed beyond that).
    if (!row.state) { const st = areaState(row.owner_phone || row.phone); if (st) { body.state = st; states++; } }
    const where = `lender_leads?${W}&id=eq.${encodeURIComponent(row.id)}`;
    // Newest SQL first: sql/008 loan amounts, sql/007 business contacts; a missing file drops only its columns.
    const tiers = [
      { ...body, business_phone: full.business_phone ?? null, business_email: full.business_email ?? null, business_email_status: full.business_email_status ?? null, loan_volume_usd: full.loan_volume_usd ?? null, avg_loan_usd: full.avg_loan_usd ?? null, meta_pixel: full.meta_pixel ?? null },
      { ...body, business_phone: full.business_phone ?? null, business_email: full.business_email ?? null, business_email_status: full.business_email_status ?? null, loan_volume_usd: full.loan_volume_usd ?? null, avg_loan_usd: full.avg_loan_usd ?? null },
      { ...body, business_phone: full.business_phone ?? null, business_email: full.business_email ?? null, business_email_status: full.business_email_status ?? null },
      body,
    ];
    for (let t = tier; t < tiers.length; t++) {
      try { await call(where, { method: 'PATCH', prefer: 'return=minimal', body: tiers[t] }); tier = t; break; }
      catch (e) { if (e.status !== 400 || t === tiers.length - 1) throw e; console.log(`  (newer columns missing: falling back, step ${t + 1})`); }
    }
    if (full.avg_loan_usd != null) loanRows++;
    if (full.meta_pixel === 'yes') pixelRows++;
    n++;
  }
  console.log(`re-saved ${n} of ${all.length} leads (columns tier ${tier}: 0 = all, 1 = without Meta Pixel, 2 = without loan amounts, 3 = without business contacts); loan amounts on ${loanRows}; Meta Pixel yes on ${pixelRows}; state filled from the area code on ${states}`);
  process.exit(0);
}

// 1. backup of everything, then delete the rest
const backup = flag('--backup') || path.join('L:/claude-scratchpad/hamza', `lender_leads.before-top${keepN}.${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(backup, JSON.stringify(all));
console.log(`backup: ${all.length} rows -> ${backup}`);
if (!has('--skip-delete')) {
  for (let i = 0; i < drop.length; i += 80) await call(`lender_leads?${W}&id=in.${inList(drop.slice(i, i + 80).map((r) => r.id))}`, { method: 'DELETE', prefer: 'return=minimal' });
  console.log(`deleted ${drop.length} leads`);
}
if (has('--skip-check')) process.exit(0);

// 2. DataForSEO + MillionVerifier on the kept leads
let extras = true;
const COLS = ['owner_email', 'owner_email_status', 'email', 'google_ads', 'data', 'csv', 'updated_at'];
const EXTRA = ['visit_band', 'marketing', 'whatsapp'];
const tally = { dfs: 0, ads: 0, mv: {} };
for (const [i, row] of keep.entries()) {
  const l = row.data && typeof row.data === 'object' ? row.data : null;
  if (!l) { console.log(`  skip ${row.company}: no stored record`); continue; }
  l.signals = l.signals || {};
  if (row.domain) {
    const d = await withRunSpend(spend, () => lookupDataForSeo(row.domain));
    if (d?.ok) { l.signals.dataforseo = d; tally.dfs++; if (d.runningGoogleAds) tally.ads++; }
    else console.log(`  DataForSEO ${row.domain}: ${d?.skipped || d?.error}`);
  }
  try { l.signals.marketing = marketingSummary(l.signals); } catch { /* keep the old summary */ }
  const emails = [l.contacts?.owner?.email, ...(l.contacts?.business?.emails || []).slice(0, 2)].filter((e) => e?.value && e.status !== 'invalid');
  for (const e of emails) {
    const st = await millionVerify(e.value);
    tally.mv[st] = (tally.mv[st] || 0) + 1;
    if (st !== 'unknown') { e.status = st; e.verifiedBy = 'MillionVerifier'; e.verifiedAt = new Date().toISOString(); }
  }
  const full = toLeadRow(l, { workspaceUuid: ws, jobId: row.job_id, runName: row.run_name, rank: row.rank });
  const pick = (cols) => Object.fromEntries(cols.map((k) => [k, full[k]]));
  const where = `lender_leads?${W}&id=eq.${encodeURIComponent(row.id)}`;
  if (extras) {
    try { await call(where, { method: 'PATCH', body: pick([...COLS, ...EXTRA]), prefer: 'return=minimal' }); }
    catch (e) { if (e.status !== 400) throw e; extras = false; console.log('  (sql/006 columns missing: writing without visit_band / marketing / whatsapp)'); }
  }
  if (!extras) await call(where, { method: 'PATCH', body: pick(COLS), prefer: 'return=minimal' });
  if ((i + 1) % 10 === 0) console.log(`  ${i + 1}/${keep.length} checked`);
}
console.log(`DataForSEO: ${tally.dfs} of ${keep.length} domains (${tally.ads} running Google Ads), spent ~US$${(spend.target.dataforseo?.costUsd || 0).toFixed(2)}`);
console.log(`MillionVerifier: ${JSON.stringify(tally.mv)} (${mvUsage.calls} credits used, ${mvUsage.cached} from cache)`);
