// Smoke run of the people + contacts stages on ~20 real small lenders.
// Usage: node scripts/lender/smoke-people.js [domain ...]
// Output: runs/dev-C/people.json (full records) + people-summary.txt
import fs from 'node:fs';
import path from 'node:path';
import { runsDir } from '../../src/lender/export.js';
import pLimit from 'p-limit';
import { newLender } from '../../src/lender/schema.js';
import { findDecisionMaker, pendingConfirmations } from '../../src/lender/people/index.js';
import { findContacts } from '../../src/lender/contacts/index.js';
import { llmUsage } from '../../src/lender/people/llm.js';
import { mvUsage, port25Open } from '../../src/lender/contacts/verify.js';
import { secState } from '../../src/lender/people/sec.js';
import { stopSearchHelper } from '../../src/searchHelper.js';
import { closeBrowser } from '../../src/browser.js';

const OUT = process.env.LENDER_SMOKE_OUT || path.join(runsDir(), 'dev-C');

// Small private / hard-money lenders found by web search on 2026-12-10 (HQ from their sites / listings).
const LENDERS = [
  ['GT Private Lending', 'gtprivatelending.com', 'Miami', 'FL'],
  ['We Lend', 'welendllc.com', null, null],
  ['Requity Group', 'requitygroup.com', null, 'FL'],
  ['Lending FLA', 'lendingfla.com', null, 'FL'],
  ['Texas Hard Money', 'texfunding.com', 'Houston', 'TX'],
  ['LJC Financial', 'ljcfinancial.com', 'Houston', 'TX'],
  ['GL&L Holdings', 'gllholdings.com', 'Houston', 'TX'],
  ['Larry the Lender', 'larrythelender.com', 'Houston', 'TX'],
  ['Gold Quest Group', 'goldquestgroup.com', 'Houston', 'TX'],
  ['Hard Money Lender Service of Orlando', 'hardmoneylenderorlando.com', 'Orlando', 'FL'],
  ['Bridgewell Capital', 'bridgewellcapital.com', null, 'FL'],
  ['Boyd Hard Money Loans', 'boydhardmoneyloans.com', null, 'FL'],
  ['Alto Capital', 'altocapital.com', null, 'FL'],
  ['Easy Street Capital', 'easystreetcap.com', 'Austin', 'TX'],
  ['Pacific Private Money', 'pacificprivatemoney.com', 'Novato', 'CA'],
  ['Center Street Lending', 'centerstreetlending.com', 'Irvine', 'CA'],
  ['Arixa Capital', 'arixacapital.com', 'Los Angeles', 'CA'],
  ['Rain City Capital', 'raincitycapital.com', 'Seattle', 'WA'],
  ['Sizzle Capital Group', 'sizzlecapitalgroup.com', null, 'FL'],
  ['Gelt Financial', 'geltfinancial.com', null, null],
];

const only = process.argv.slice(2);
const list = LENDERS.filter(([, d]) => !only.length || only.includes(d));

const t0 = Date.now();
const p25 = await port25Open();
console.log(`port 25 outbound: ${p25 ? 'open' : 'blocked'}; MillionVerifier key: ${process.env.MILLIONVERIFIER_API_KEY ? 'set' : 'not set'}`);
const limit = pLimit(3);
const records = await Promise.all(list.map(([company, domain, city, state]) => limit(async () => {
  const lender = newLender({ company, website: `https://${domain}`, domain, hq: { city, state } });
  const started = Date.now();
  try {
    await findDecisionMaker(lender, { render: true });
    await findContacts(lender, { render: true });
  } catch (e) {
    lender.notes.push(`smoke: ${e.stack?.split('\n').slice(0, 2).join(' ')}`);
  }
  lender.pending = pendingConfirmations(lender);
  const dm = lender.decisionMaker;
  console.log(`${domain.padEnd(28)} ${((Date.now() - started) / 1000).toFixed(0)}s  DM: ${dm ? `${dm.name} (${dm.title}) ${dm.confirmed ? 'CONFIRMED' : 'unconfirmed'} [${[...new Set(dm.sources.map((s) => s.source))].join(',')}]` : '-'}`
    + `  email: ${lender.contacts.owner.email ? `${lender.contacts.owner.email.value} ${lender.contacts.owner.email.status}` : '-'}  li: ${lender.linkedin.owner ? lender.linkedin.owner.confidence : '-'}`);
  return lender;
})));

const summary = records.map((l) => ({
  domain: l.domain,
  decisionMaker: l.decisionMaker ? `${l.decisionMaker.name} | ${l.decisionMaker.title} | ${l.decisionMaker.confirmed ? 'confirmed' : 'unconfirmed'} | ${[...new Set(l.decisionMaker.sources.map((s) => s.source))].join(',')}` : null,
  people: l.people.map((p) => `${p.name} (${p.title || '?'}) [${[...new Set(p.sources.map((s) => s.source))].join(',')}]`),
  ownerEmail: l.contacts.owner.email,
  ownerPhone: l.contacts.owner.phone,
  businessEmails: l.contacts.business.emails.map((e) => `${e.value} ${e.status}`),
  businessPhones: l.contacts.business.phones.map((p) => `${p.value} ${p.type} ${p.source}`),
  whatsapp: l.contacts.business.whatsapp,
  linkedin: l.linkedin,
  socials: Object.fromEntries(Object.entries(l.socials).filter(([, v]) => v)),
  notes: l.notes,
}));

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'people.json'), JSON.stringify({
  ranAt: new Date().toISOString(),
  seconds: Math.round((Date.now() - t0) / 1000),
  port25: p25,
  llm: llmUsage,
  millionVerifier: { keySet: Boolean(process.env.MILLIONVERIFIER_API_KEY), ...mvUsage },
  secArchiveRefused: secState.archiveRefused,
  summary,
  records,
}, null, 2));
const n = records.length;
const c = (f) => records.filter(f).length;
console.log(`\n${n} lenders in ${Math.round((Date.now() - t0) / 1000)}s | DM ${c((l) => l.decisionMaker)} (confirmed ${c((l) => l.decisionMaker?.confirmed)}) | owner email ${c((l) => l.contacts.owner.email)} (verified ${c((l) => l.contacts.owner.email?.status === 'verified')}) | owner phone ${c((l) => l.contacts.owner.phone)} | li owner ${c((l) => l.linkedin.owner)} | li company ${c((l) => l.linkedin.company)}`);
console.log(`LLM: ${JSON.stringify(llmUsage)}  -> ${path.join(OUT, 'people.json')}`);
stopSearchHelper();
await closeBrowser();
process.exit(0);
