import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { newLender } from '../../src/lender/schema.js';
import {
  dialerFields, toLenderCsv, rankLenders, csvCell, buildReport, writeOutputs, runDirFor, findRunDir, bestBusinessEmail, CSV_COLUMNS,
} from '../../src/lender/export.js';
import { tempRunsDir } from './helpers.js';

let runs;
beforeAll(() => { runs = tempRunsDir(); });

const base = (extra) => newLender({ company: 'Acme Lending', website: 'https://acme.com', hq: { city: 'Miami', state: 'FL' }, ...extra });

describe('dialer columns', () => {
  it('owner phone first, else business phone; verified owner email only, else best business email', () => {
    const l = base({ decisionMaker: { name: 'Jane Q. Roe', firstName: 'Jane', lastName: 'Roe', title: 'Founder', confirmed: true, sources: [] } });
    l.contacts.business.phones = [{ value: '(800) 555-0000', e164: '+18005550000', type: 'toll_free' }, { value: '(305) 555-0001', e164: '+13055550001', type: 'landline' }];
    l.contacts.business.emails = [
      { value: 'info@acme.com', status: 'unknown', generic: true },
      { value: 'guess@acme.com', status: 'guess' },
      { value: 'loans@acme.com', status: 'unknown', generic: false },
    ];
    l.contacts.owner.email = { value: 'jane@acme.com', status: 'catch_all', source: 'pattern' };
    let d = dialerFields(l);
    expect(d).toMatchObject({ firstName: 'Jane', lastName: 'Roe', phone: '+13055550001', email: 'loans@acme.com', company: 'Acme Lending', title: 'Founder', emailIsOwner: false, phoneIsOwner: false });
    l.contacts.owner.email.status = 'verified';
    l.contacts.owner.phone = { value: '(305) 555-0099', e164: '+13055550099' };
    d = dialerFields(l);
    expect(d).toMatchObject({ phone: '+13055550099', email: 'jane@acme.com', emailIsOwner: true, phoneIsOwner: true });
    expect(bestBusinessEmail(base())).toBeNull();
  });

  it('no decision maker: names blank, company still there', () => {
    expect(dialerFields(base())).toMatchObject({ firstName: null, lastName: null, title: null, company: 'Acme Lending' });
  });
});

describe('CSV', () => {
  it('first columns are exactly the Aerophone import columns; ranked by grade then points; blocked left out', () => {
    expect(CSV_COLUMNS.slice(0, 6).map(([h]) => h)).toEqual(['First Name', 'Last Name', 'Phone', 'Email', 'Company', 'Title']);
    const ls = [
      base({ company: 'B low', website: 'https://b1.com', score: { grade: 'B', points: 20 } }),
      base({ company: 'A', website: 'https://a.com', score: { grade: 'A', points: 50 } }),
      base({ company: 'B high', website: 'https://b2.com', score: { grade: 'B', points: 40 } }),
      base({ company: 'none', website: 'https://n.com' }),
      base({ company: 'Blocked', website: 'https://kiavi.com', blocked: 'big_lender', score: { grade: 'A', points: 99 } }),
      base({ company: 'C', website: 'https://c.com', score: { grade: 'C', points: 80 } }),
    ];
    expect(rankLenders(ls).map((l) => l.company)).toEqual(['A', 'B high', 'B low', 'C', 'none']);
    expect(ls.find((l) => l.blocked).rank).toBeNull();
    const rows = toLenderCsv(ls).split('\r\n');
    expect(rows).toHaveLength(6);
    expect(rows[1].split(',')[4]).toBe('A');
    expect(rows.join('\n')).not.toContain('Blocked');
  });

  it('escapes quotes/commas and defuses formulas but keeps +1 phones', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
    expect(csvCell('+13055550001')).toBe('+13055550001');
    expect(csvCell(null)).toBe('');
  });
});

describe('report + files', () => {
  it('report has stage counts, coverage, grades, blocked reasons', () => {
    const ls = [base({ score: { grade: 'A', points: 50 }, decisionMaker: { name: 'Jane Roe', title: 'Founder', confirmed: true, sources: [] } }), base({ website: 'https://k.com', blocked: 'bank' })];
    const md = buildReport({ name: 't', status: 'done', lenders: ls, stageStats: { qualify: { in: 2, ran: 1, errors: 0, skipped: 1, ms: 1500 } }, done: { qualify: 'x' } });
    expect(md).toContain('| qualify | yes | 2 | 1 | 0 | 1 | 2s |');
    expect(md).toContain('- bank: 1');
    expect(md).toContain('| A | 1 |');
    expect(md).toContain('| Decision maker confirmed (2 sources) | 1 | 100% |');
    expect(md).toContain('No gold lenders in this run.');
  });

  it('writeOutputs writes csv/json/report and includes eval when gold lenders are present', () => {
    const dir = runDirFor('export-test');
    expect(dir.startsWith(runs)).toBe(true);
    expect(path.basename(dir)).toMatch(/^\d{4}-\d{2}-\d{2}-export-test$/);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'state.json'), '{}');
    const gold = [{ id: 'acme.com', company: 'Acme Lending', domain: 'acme.com', expect: { type: 'direct_lender', blocked: null, grade: 'A' }, decisionMaker: { name: 'Jane Roe', title: 'Founder', sources: ['u'] } }];
    const state = { name: 'export-test', status: 'done', lenders: [base({ score: { grade: 'A', points: 50 }, type: 'direct_lender', decisionMaker: { name: 'Jane Roe', title: 'Founder & CEO', confirmed: true, sources: [] } })] };
    const files = writeOutputs(dir, state, { gold });
    expect(fs.readFileSync(files.csv, 'utf8').charCodeAt(0)).toBe(0xfeff);
    expect(JSON.parse(fs.readFileSync(files.json, 'utf8'))[0].rank).toBe(1);
    const md = fs.readFileSync(files.report, 'utf8');
    expect(md).toContain('Gold lenders: 1, found in run: 1');
    expect(state.eval.summary.decisionMakerExact.precision).toBe(1);
    expect(findRunDir('export-test')).toBe(dir);
    expect(findRunDir(path.basename(dir))).toBe(dir);
    expect(findRunDir('nope-nope')).toBeNull();
  });
});
