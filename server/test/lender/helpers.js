// Shared offline stubs for the lender pipeline tests (builders A/B/C replaced by tiny fakes).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** A fresh runs folder under server/data-test (git-ignored) and LENDER_RUNS_DIR pointing at it. */
export function tempRunsDir() {
  const dir = path.join(serverRoot, 'data-test', `lender-runs-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  process.env.LENDER_RUNS_DIR = dir;
  process.env.LENDER_LLM = 'false'; // never call Claude from tests
  return dir;
}

export function stubModules() {
  const calls = { discover: 0, qualify: 0, signals: 0, score: 0, people: 0, contacts: 0 };
  const discovered = [
    { company: 'Sunshine Private Lending LLC', website: 'https://www.sunshinepl.com', hq: { city: 'Tampa', state: 'FL' }, discoveredFrom: [{ source: 'privatelenderlink', url: 'https://pll/1', detail: '40 loans' }], activity: { loans: 40, period: '2025', source: 'privatelenderlink', url: 'https://pll/1' } },
    { company: 'Sunshine Private Lending', website: 'https://sunshinepl.com/', hq: { state: 'FL' }, discoveredFrom: [{ source: 'sfranalytics', url: 'https://sfra/2' }] },
    { company: 'Lone Star Bridge Capital', website: 'https://lonestarbridge.com', hq: { city: 'Austin', state: 'TX' }, discoveredFrom: [{ source: 'aapl', url: 'https://aapl/3' }] },
    { company: 'Heavy Ads Lending', website: 'https://heavyads.com', hq: { state: 'TX' }, discoveredFrom: [{ source: 'biggerpockets', url: 'https://bp/4' }] },
    { company: 'Kiavi', website: 'https://www.kiavi.com', hq: { state: 'CA' }, blocked: 'big_lender', discoveredFrom: [{ source: 'sfranalytics', url: 'https://sfra/5' }] },
  ];
  const modules = {
    async discoverLenders(opts) { calls.discover += 1; opts.stats.raw = discovered.length; return discovered.map((d) => JSON.parse(JSON.stringify(d))); },
    async qualifyLender(l) { calls.qualify += 1; l.type = 'direct_lender'; l.typeEvidence = { confidence: 0.9, reasons: ['stub'], url: l.website }; l.stages.qualify = new Date().toISOString(); return l; },
    async collectSignals(l) {
      calls.signals += 1;
      l.signals.googleAds = { running: l.domain === 'heavyads.com', evidence: 'stub', url: null };
      l.signals.gbp = { rating: 4.8, reviews: l.domain === 'heavyads.com' ? 400 : 12, url: null, name: l.company };
      return l;
    },
    async scoreLender(l) {
      calls.score += 1;
      const heavy = l.signals?.googleAds?.running === true;
      const dm = Boolean(l.decisionMaker);
      const points = (heavy ? -20 : 20) + (dm ? 30 : 0) + (l.activity?.loans ? 10 : 0);
      l.score = { grade: heavy ? 'C' : dm ? (points >= 50 ? 'A' : 'B') : 'B', points, reasons: ['stub'], whyFit: heavy ? null : 'Active lender, no ads.', caps: heavy ? ['heavy marketing (Google Ads + big footprint)'] : [] };
      return l;
    },
    async findDecisionMaker(l) {
      calls.people += 1;
      if (l.domain === 'sunshinepl.com') {
        l.people = [{ name: 'Maria Lopez', title: 'Founder & CEO', sources: [{ source: 'website', url: 'https://sunshinepl.com/about' }, { source: 'sec_form_d', url: 'https://sec/x' }] }];
        l.decisionMaker = { name: 'Maria Lopez', firstName: 'Maria', lastName: 'Lopez', title: 'Founder & CEO', sources: l.people[0].sources, confirmed: true };
      }
      if (l.domain === 'lonestarbridge.com') {
        l.people = [{ name: 'Tom Reed', title: 'President', sources: [{ source: 'website', url: 'https://lonestarbridge.com/team' }] }];
        l.decisionMaker = { name: 'Tom Reed', firstName: 'Tom', lastName: 'Reed', title: 'President', sources: l.people[0].sources, confirmed: false };
      }
      return l;
    },
    async findContacts(l) {
      calls.contacts += 1;
      if (l.domain === 'sunshinepl.com') {
        l.contacts.business.phones = [{ value: '(800) 555-0100', e164: '+18005550100', type: 'toll_free', source: 'website', url: 'https://sunshinepl.com' }, { value: '(813) 555-0101', e164: '+18135550101', type: 'landline', source: 'website', url: 'https://sunshinepl.com/contact' }];
        l.contacts.business.emails = [{ value: 'info@sunshinepl.com', source: 'website', url: 'https://sunshinepl.com/contact', status: 'unknown', generic: true }];
        l.contacts.owner.email = { value: 'maria@sunshinepl.com', status: 'verified', source: 'pattern+mv', url: null };
        l.contacts.owner.phone = { value: '(813) 555-0199', e164: '+18135550199', source: 'website', url: 'https://sunshinepl.com/team' };
      }
      if (l.domain === 'lonestarbridge.com') {
        l.contacts.business.emails = [{ value: 'loans@lonestarbridge.com', source: 'website', url: 'u', status: 'unknown' }];
        l.contacts.business.phones = [{ value: '(512) 555-0102', e164: '+15125550102', type: 'landline', source: 'website', url: 'u' }];
        l.contacts.owner.email = { value: 'tom@lonestarbridge.com', status: 'guess', source: 'pattern-guess', url: null };
      }
      return l;
    },
    recomputeDecisionMaker: null,
  };
  return { modules, calls, discovered };
}
