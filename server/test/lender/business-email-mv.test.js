// Business emails get a MillionVerifier check when a key (or a test mv) is given; SMTP is not needed.
import { describe, it, expect, beforeAll } from 'vitest';
import { findContacts } from '../../src/lender/contacts/index.js';
import { traceFor } from '../../src/lender/trace.js';

beforeAll(() => { process.env.LENDER_OFFLINE = '1'; process.env.LENDER_SMTP = 'off'; delete process.env.MILLIONVERIFIER_API_KEY; });
const fetch = async (url) => ({ status: 404, url, body: '' });
const lead = () => ({
  company: 'Acme Funding', domain: 'acmefunding.com', website: 'https://acmefunding.com', notes: [],
  contacts: { business: { emails: [
    { value: 'info@acmefunding.com', status: 'unknown', source: 'website' },
    { value: 'loans@acmefunding.com', status: 'unknown', source: 'website' },
    { value: 'old@other.com', status: 'verified', source: 'website' },
  ], phones: [], whatsapp: [] }, owner: { email: null, phone: null } },
});

describe('business email MillionVerifier check', () => {
  it('checks every unchecked business email, skips already-checked ones', async () => {
    const asked = [];
    const mv = async (e) => { asked.push(e); return e.startsWith('info') ? 'verified' : 'invalid'; };
    const l = lead();
    await findContacts(l, { fetch, mv, skipSec: true, skipAapl: true, search: null });
    expect(asked).toEqual(['info@acmefunding.com', 'loans@acmefunding.com']);
    const st = Object.fromEntries(l.contacts.business.emails.map((e) => [e.value, e.status]));
    expect(st).toMatchObject({ 'info@acmefunding.com': 'verified', 'loans@acmefunding.com': 'invalid', 'old@other.com': 'verified' });
    expect(traceFor(l, 'business_email').some((e) => e.layer === 'MillionVerifier mailbox check' && e.result === 'confirmed')).toBe(true);
  });

  it('a catch-all answer marks the rest of the domain catch-all without more checks', async () => {
    const asked = [];
    const l = lead();
    await findContacts(l, { fetch, mv: async (e) => { asked.push(e); return 'catch_all'; }, skipSec: true, skipAapl: true, search: null });
    expect(asked).toEqual(['info@acmefunding.com']);
    expect(l.contacts.business.emails.filter((e) => e.value.endsWith('@acmefunding.com')).every((e) => e.status === 'catch_all')).toBe(true);
  });

  it('no key and no mv: nothing is checked', async () => {
    const l = lead();
    await findContacts(l, { fetch, skipSec: true, skipAapl: true, search: null });
    expect(l.contacts.business.emails[0].status).toBe('unknown');
  });
});
