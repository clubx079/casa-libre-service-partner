import { describe, it, expect } from 'vitest';
import { leadDb, leadDbSettings, toLeadRow, runToRows } from '../../src/lender/leadDb.js';
import { filterLeads, leadsToCsv, leadKpis } from '../../src/lender/leadView.js';

const ENV = { LEADFINDER_DB_URL: 'https://db.example.test/rest/v1/', LEADFINDER_DB_SECRET_KEY: 'sk_test' };
function fakeFetch(reply = () => []) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: decodeURIComponent(url), init, body: init.body ? JSON.parse(init.body) : undefined });
    const out = reply(decodeURIComponent(url), init);
    return { ok: out?.status ? out.status < 400 : true, status: out?.status || 200, text: async () => JSON.stringify(out?.body ?? out ?? []) };
  };
  return { fn, calls };
}

const lender = (o = {}) => ({
  id: 'tuskercap.com', company: 'Tusker Capital', domain: 'tuskercap.com', website: 'https://tuskercap.com',
  score: { grade: 'A', points: 89, whyFit: 'Funds loans, no ads.', reasons: [] },
  decisionMaker: { name: 'Alan Lane', title: 'CEO', confirmed: true, sources: [{ source: 'aapl' }, { source: 'website' }] },
  contacts: { owner: { email: { value: 'alan@tuskercap.com', status: 'catch_all', source: 'pattern-guess' } }, business: { phones: [{ value: '(512) 813-9944', e164: '+15128139944', type: 'landline' }], emails: [] } },
  hq: { city: 'Austin', state: 'TX' }, lendsIn: ['TX'], activity: { loans: 15, lastLoan: '2026-11-04T00:00:00Z', last90: 1 },
  signals: { googleAds: { running: false }, gbp: { reviews: 9, rating: 4.8 }, traffic: { tier: 'none' } },
  ...o,
});

describe('settings', () => {
  it('needs url + key and strips /rest/v1', () => {
    expect(leadDbSettings({})).toBeNull();
    expect(leadDbSettings(ENV)).toEqual({ url: 'https://db.example.test', key: 'sk_test' });
    expect(leadDb({ env: {} }).configured).toBe(false);
  });
  it('throws a 503 when not configured', async () => {
    await expect(leadDb({ env: {} }).list('w1')).rejects.toMatchObject({ status: 503 });
  });
});

describe('rows', () => {
  it('maps a lender to a row for one workspace, never with sales fields', () => {
    const r = toLeadRow(lender(), { workspaceUuid: 'w1', jobId: 'j1', runName: 'run-a', rank: 1 });
    expect(r).toMatchObject({ workspace_uuid: 'w1', id: 'tuskercap.com', job_id: 'j1', grade: 'A', points: 89, owner_name: 'Alan Lane', owner_confirmed: true, phone: '+15128139944', state: 'TX', last_loan: '2026-11-04', loans_90d: 1, google_ads: 'no', reviews: 9 });
    expect(Object.keys(r).some((k) => k.startsWith('sales_'))).toBe(false);
    expect(r.csv['First Name']).toBe('Alan');
    expect(r.data.research.score).toBeTypeOf('number');
    expect(r.research_score).toBe(r.data.research.score);
  });
  it('run counts leave blocked lenders out of the grades', () => {
    const { run, rows } = runToRows({ name: 'x', lenders: [lender(), lender({ id: 'b.com', blocked: { reason: 'not_lender' }, score: { grade: 'C', points: 1 } })] }, { workspaceUuid: 'w1', runName: 'r' });
    expect(run).toMatchObject({ workspace_uuid: 'w1', name: 'r', lenders: 2, grade_a: 1, grade_c: 0, blocked: 1 });
    expect(rows[1].blocked).toBe('not_lender');
  });
});

describe('client calls', () => {
  it('upserts on (workspace_uuid, id) with merge-duplicates, in batches of 50', async () => {
    const f = fakeFetch();
    const rows = Array.from({ length: 120 }, (_, i) => toLeadRow(lender({ id: `l${i}.com` }), { workspaceUuid: 'w1' }));
    await leadDb({ env: ENV, fetchImpl: f.fn }).upsert({ run: { workspace_uuid: 'w1', name: 'r' }, rows });
    expect(f.calls[0].url).toContain('lender_lead_runs?on_conflict=workspace_uuid,name');
    const leadCalls = f.calls.filter((c) => c.url.includes('lender_leads?on_conflict=workspace_uuid,id'));
    expect(leadCalls.map((c) => c.body.length)).toEqual([50, 50, 20]);
    expect(f.calls[0].init.headers).toMatchObject({ apikey: 'sk_test', Authorization: 'Bearer sk_test', Prefer: 'resolution=merge-duplicates,return=minimal' });
  });
  it('every read and write is scoped to the workspace', async () => {
    const f = fakeFetch((url, init) => (init.method === 'PATCH' ? [{ id: 'a.com', sales_status: 'called' }] : []));
    const db = leadDb({ env: ENV, fetchImpl: f.fn });
    await db.list('w1'); await db.get('w1', 'a.com'); await db.saveSales('w1', 'a.com', { status: 'called' }, 'x@y.z');
    await db.exportRows('w1', ['a.com', 'b.com']); await db.knownIds('w1'); await db.removeWorkspace('w1');
    for (const c of f.calls) expect(c.url).toContain('workspace_uuid=eq.w1');
    const patch = f.calls.find((c) => c.init.method === 'PATCH');
    expect(patch.body).toMatchObject({ sales_status: 'called', sales_updated_by: 'x@y.z' });
    expect(f.calls.find((c) => c.url.includes('id=in.')).url).toContain('id=in.("a.com","b.com")');
    // Requests without a body (GET, DELETE) send no Content-Type (the gateway rejects an empty JSON body).
    for (const c of f.calls.filter((x) => x.init.body === undefined)) expect(c.init.headers['Content-Type']).toBeUndefined();
    expect(patch.init.headers['Content-Type']).toBe('application/json');
  });
  it('rejects unknown statuses and reports missing tables clearly', async () => {
    const db = leadDb({ env: ENV, fetchImpl: fakeFetch().fn });
    await expect(db.saveSales('w1', 'a', { status: 'nope' })).rejects.toMatchObject({ status: 400 });
    const missing = leadDb({ env: ENV, fetchImpl: fakeFetch(() => ({ status: 404, body: { code: 'PGRST205', message: 'relation does not exist' } })).fn });
    await expect(missing.list('w1')).rejects.toThrow(/sql\/001_lead_finder.sql/);
  });
  it('exportRows keeps the requested order', async () => {
    const f = fakeFetch(() => [{ id: 'b' }, { id: 'a' }]);
    expect((await leadDb({ env: ENV, fetchImpl: f.fn }).exportRows('w1', ['a', 'b'])).map((r) => r.id)).toEqual(['a', 'b']);
  });
});

describe('view helpers', () => {
  const rows = [
    { id: '1', company: 'A1', grade: 'A', points: 80, owner_name: 'X', owner_confirmed: true, phone: '1' },
    { id: '2', company: 'C1', grade: 'C', points: 5 },
    { id: '3', company: 'B1', grade: 'B', points: 50, blocked: 'not_lender' },
  ];
  it('A+B default hides C and blocked', () => expect(filterLeads(rows).map((r) => r.id)).toEqual(['1']));
  it('kpis', () => expect(leadKpis(rows)).toMatchObject({ total: 2, A: 1, C: 1, blocked: 1, abWithOwner: 1 }));
  it('csv: engine columns, sales columns, BOM and formula guard', () => {
    const csv = leadsToCsv([{ csv: { 'First Name': 'Al', Note: '=cmd()', Points: -22 }, sales_status: 'meeting', sales_note: 'hi' }]);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    const [head, line] = csv.slice(1).trim().split('\r\n');
    expect(head).toBe('First Name,Note,Points,Sales Status,Sales Note,Sales Updated');
    expect(line).toBe("Al,'=cmd(),-22,Meeting booked,hi,");
  });
});

describe('owner email shown only when real', async () => {
  const { toLeadRow } = await import('../../src/lender/leadDb.js');
  const { realOwnerEmail, dialerFields } = await import('../../src/lender/export.js');
  const base = (email) => ({ id: 'x.com', company: 'X', domain: 'x.com', decisionMaker: { name: 'Al Lane', title: 'CEO' }, contacts: { owner: { email }, business: { emails: [{ value: 'hello@x.com', status: 'catch_all', source: 'website', url: 'https://x.com/contact' }], phones: [] } } });
  it('drops old pattern guesses (catch_all / guess) from the row, the record and the CSV', () => {
    for (const email of [{ value: 'al@x.com', status: 'catch_all', source: 'pattern-guess', url: null }, { value: 'al@x.com', status: 'guess', source: 'pattern-guess', url: null }]) {
      const l = base(email);
      expect(realOwnerEmail(l)).toBeNull();
      const row = toLeadRow(l);
      expect(row.owner_email).toBeNull();
      expect(row.data.contacts.owner.email).toBeNull();
      expect(row.email).toBe('hello@x.com');
      expect(JSON.stringify(row)).not.toContain('al@x.com');
      expect(l.contacts.owner.email.value).toBe('al@x.com'); // the run state itself is not changed
    }
  });
  it('keeps published (with a page) and mailbox-confirmed addresses', () => {
    const pub = base({ value: 'al@x.com', status: 'unknown', source: 'published_web', url: 'https://press.com/a' });
    expect(toLeadRow(pub).owner_email).toBe('al@x.com');
    expect(dialerFields(pub)).toMatchObject({ email: 'al@x.com', emailIsOwner: true });
    expect(realOwnerEmail(base({ value: 'al@x.com', status: 'unknown', source: 'published', url: null }))).toBeNull();
    expect(toLeadRow(base({ value: 'al@x.com', status: 'verified', source: 'pattern+smtp', url: null })).owner_email).toBe('al@x.com');
    expect(toLeadRow(base({ value: 'al@x.com', status: 'invalid', source: 'published', url: 'u' })).owner_email).toBeNull();
  });
});
