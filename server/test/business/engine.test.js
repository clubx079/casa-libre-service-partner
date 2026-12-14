// The business engine (Find businesses): search lead -> lender-shaped record -> people + contacts stages -> search
// lead. Offline: a fake site, no web search, no Claude, mailbox checks stubbed. Owner emails are never guessed.
import { describe, it, expect, beforeAll } from 'vitest';
import { searchLeadToRecord, recordToSearchLead, runBusinessEngine, mergeReenriched, slimLead, realOwnerEmail } from '../../src/business/engine.js';
import { explainLead } from '../../src/lender/explain.js';
import { toCsv } from '../../src/csv.js';

beforeAll(() => {
  process.env.LENDER_OFFLINE = '1';
  process.env.LENDER_LLM = 'false';
  process.env.LENDER_SMTP = 'off';
  delete process.env.MILLIONVERIFIER_API_KEY;
});

const fakeFetch = (map, seen = []) => async (url) => {
  seen.push(url);
  const k = Object.keys(map).find((x) => x.replace(/\/$/, '') === String(url).replace(/\/$/, ''));
  return k ? { status: 200, url, body: map[k] } : { status: 404, url, body: '' };
};

const SITE = 'https://habitare.com.py';
const HOME = `<html><head><title>Habitare Inmobiliaria</title></head><body>
  <nav><a href="/">Inicio</a> <a href="/lotes">Lotes</a> <a href="/nosotros">Nosotros</a> <a href="/contacto">Contacto</a></nav>
  <h1>Habitare Inicio Lotes</h1>
  <h2>Avenida Santa Teresa</h2><p>Oficina principal</p>
  <p>Avenida Santa Teresa 1234, Asunción, Paraguay. Tel: (021) 555-123</p>
  <a href="https://wa.me/595981444555">Escríbenos por WhatsApp</a>
  <p>info@habitare.com.py</p>
</body></html>`;
const ABOUT = `<html><body><h1>Nosotros</h1><h2>Nuestro equipo</h2>
  <div class="team"><div class="card"><h3>María González</h3><p>Fundadora y Directora General</p></div>
  <div class="card"><h3>Carlos Benítez</h3><p>Asesor comercial</p></div></div>
  <p>Habitare fue fundada en 2009 por María González.</p></body></html>`;
const CONTACT = '<html><body><h1>Contacto</h1><p>Ventas: ventas@habitare.com.py</p><p>Celular 0982 111 222</p></body></html>';

const listingLead = () => ({
  business: 'Habitare Inmobiliaria', category: 'Inmobiliaria', address: 'Avenida Santa Teresa 1234, Asunción, Paraguay',
  website: SITE, rating: 4.7, reviews: 31, mapsUrl: 'https://maps.example/habitare', source: 'google_maps',
  phone: '021 555 123', phones: [{ e164: '+59521555123', display: '+595 21 555123', type: 'FIXED_LINE', source: 'listing' }],
  emails: [], whatsapp: [], socials: {}, notes: [],
});

describe('search lead <-> engine record', () => {
  it('maps a listing into a business record in the job country', () => {
    const rec = searchLeadToRecord(listingLead(), { country: 'PY', city: 'Asunción' });
    expect(rec).toMatchObject({ kind: 'business', country: 'PY', lang: 'es', company: 'Habitare Inmobiliaria', website: SITE, domain: 'habitare.com.py' });
    expect(rec.hq).toMatchObject({ city: 'Asunción', country: 'PY', address: 'Avenida Santa Teresa 1234, Asunción, Paraguay' });
    expect(rec.signals.gbp.phone).toBe('+59521555123');
    expect(rec.trace.filter((e) => e.stage === 'discover').map((e) => e.field)).toEqual(['website', 'hq']);
  });
  it('a Facebook "website" is a social page, not the business site', () => {
    const rec = searchLeadToRecord({ ...listingLead(), website: 'https://www.facebook.com/habitarepy' }, { country: 'PY' });
    expect(rec.website).toBeNull();
    expect(rec.domain).toBeNull();
    expect(rec.socials.facebook).toBe('https://www.facebook.com/habitarepy');
  });
  it('maps an engine record back to the search-lead shape (owner fields, business emails, WhatsApp)', () => {
    const rec = searchLeadToRecord(listingLead(), { country: 'PY' });
    rec.decisionMaker = { name: 'María González', title: 'Fundadora', confirmed: true, basis: 'website and register', sources: [{ source: 'website', url: `${SITE}/nosotros` }] };
    rec.people = [{ name: 'María González', title: 'Fundadora', sources: [{ source: 'website', url: `${SITE}/nosotros` }] }];
    rec.contacts.owner = { email: { value: 'maria@habitare.com.py', source: 'published', url: `${SITE}/nosotros`, status: 'unknown' }, phone: { value: '0982 111 222', e164: '+595982111222', source: 'website', confidence: 'confirmed', url: `${SITE}/contacto` }, whatsapp: null };
    rec.contacts.business.emails = [{ value: 'info@habitare.com.py', source: 'website', url: SITE, status: 'unknown' }, { value: 'bad@habitare.com.py', source: 'website', url: SITE, status: 'invalid' }];
    rec.contacts.business.whatsapp = [{ value: '+595981444555', e164: '+595981444555', url: SITE, source: 'website' }];
    const lead = recordToSearchLead(listingLead(), rec);
    expect(lead.decisionMaker).toMatchObject({ name: 'María González', role: 'Founder', confirmed: true, email: 'maria@habitare.com.py', emailStatus: 'found', phone: expect.stringMatching(/^\+595 982/) });
    expect(lead.emails.map((e) => e.email)).toEqual(['maria@habitare.com.py', 'info@habitare.com.py']);
    expect(lead.whatsapp).toEqual(['+595981444555']);
    expect(lead.phones[0]).toMatchObject({ e164: '+59521555123', source: 'listing' });
    expect(lead.country).toBe('PY');
    expect(lead.engine).toMatchObject({ kind: 'business', country: 'PY' });
    // The list view drops the trail; the full lead keeps it.
    const slim = slimLead({ ...lead, id: 'x' });
    expect(slim.engine.trace).toBeUndefined();
    expect(slim.engine.traceCount).toBe(lead.engine.trace.length);
    // CSV has the new columns.
    const csv = toCsv([lead]).split('\r\n');
    expect(csv[0]).toMatch(/Owner,Owner Title,Owner Confirmed,Owner Email,Owner Email Status/);
    expect(csv[1]).toContain('Confirmed');
    expect(csv[1]).toContain('maria@habitare.com.py');
  });
  it('a guessed or unconfirmed owner email never reaches the lead', () => {
    expect(realOwnerEmail({ value: 'maria@x.com', source: 'pattern', status: 'guess' })).toBeNull();
    expect(realOwnerEmail({ value: 'maria@x.com', source: 'pattern', status: 'catch_all' })).toBeNull();
    expect(realOwnerEmail({ value: 'maria@x.com', source: 'pattern', status: 'unknown' })).toBeNull();
    expect(realOwnerEmail({ value: 'maria@x.com', source: 'published', status: 'unknown' })).toBeNull(); // no page link
    expect(realOwnerEmail({ value: 'maria@x.com', source: 'published', url: 'https://x.com/a', status: 'unknown' })).toBeTruthy();
    expect(realOwnerEmail({ value: 'maria@x.com', source: 'pattern', status: 'verified' })).toBeTruthy();
    const rec = searchLeadToRecord(listingLead(), { country: 'PY' });
    rec.decisionMaker = { name: 'María González', title: 'Fundadora', confirmed: false, sources: [] };
    rec.contacts.owner = { email: { value: 'maria@habitare.com.py', source: 'pattern', status: 'catch_all' }, phone: null, whatsapp: null };
    const lead = recordToSearchLead(listingLead(), rec);
    expect(lead.decisionMaker.email).toBeNull();
    expect(lead.emails.map((e) => e.email)).not.toContain('maria@habitare.com.py');
    expect(lead.engine.contacts.owner.email).toBeNull();
  });
});

describe('runBusinessEngine on a Paraguay site (offline)', () => {
  let result;
  const seen = [];
  const mvCalls = [];
  beforeAll(async () => {
    const fetch = fakeFetch({ [`${SITE}/`]: HOME, [`${SITE}/nosotros`]: ABOUT, [`${SITE}/contacto`]: CONTACT }, seen);
    result = await runBusinessEngine(listingLead(), {
      country: 'PY', city: 'Asunción', fetch, search: null, render: false, llm: false,
      // Every mailbox check says catch-all: nothing can be confirmed, so no owner email may appear.
      smtp: async (_d, emails) => Object.fromEntries(emails.map((e) => [e, 'catch_all'])),
      mv: async (e) => { mvCalls.push(e); return 'catch_all'; },
    });
  }, 60000);

  it('names the founder from the Spanish team page, never the address or the nav text', () => {
    const { lead } = result;
    expect(lead.decisionMaker?.name).toBe('María González');
    expect(lead.decisionMaker?.role).toBe('Founder');
    const names = [lead.decisionMaker?.name, ...lead.people.map((p) => p.name)];
    expect(names).not.toContain('Avenida Santa Teresa');
    expect(names).not.toContain('Habitare Inicio Lotes');
    expect(lead.decisionMaker?.title || '').not.toMatch(/^principal$/i);
  });
  it('never produces a guessed owner email, not even in the trail', () => {
    const { lead, record } = result;
    expect(lead.decisionMaker?.email).toBeNull();
    expect(lead.emails.some((e) => e.owner)).toBe(false);
    for (const guess of ['maria@habitare.com.py', 'mgonzalez@habitare.com.py', 'maria.gonzalez@habitare.com.py']) {
      expect(JSON.stringify(lead)).not.toContain(guess);
      expect(JSON.stringify(record.trace)).not.toContain(guess);
    }
  });
  it('reads Paraguay phones and WhatsApp from the site', () => {
    const { lead } = result;
    const all = lead.phones.map((p) => p.e164);
    expect(all).toContain('+59521555123');
    expect(lead.whatsapp).toContain('+595981444555');
    expect(lead.emails.map((e) => e.email)).toEqual(expect.arrayContaining(['info@habitare.com.py', 'ventas@habitare.com.py']));
  });
  it('skips US-only sources with the reason, and the trail explains every business data point', () => {
    const { record, lead } = result;
    const usOnly = record.trace.filter((e) => e.result === 'skipped' && /US-only source; business is in PY/.test(e.detail || ''));
    expect(usOnly.length).toBeGreaterThan(0);
    const layers = usOnly.map((e) => e.layer).join(' | ');
    expect(layers).toMatch(/register/i);
    expect(layers).toMatch(/SEC|Form D/);
    // No lender-only fields in the business explanation.
    const rows = explainLead(lead.engine);
    expect(rows.map((r) => r.field)).toEqual(expect.arrayContaining(['website', 'owner', 'owner_email', 'owner_phone', 'business_email', 'business_phone']));
    expect(rows.map((r) => r.field)).not.toContain('loan_activity');
    expect(JSON.stringify(rows)).not.toMatch(/\blender\b/i);
  });
  it('did not fetch linkedin.com', () => {
    expect(seen.some((u) => /linkedin\.com/.test(u))).toBe(false);
  });
});

describe('re-enrich merge', () => {
  const oldLead = () => ({
    id: 'L1', business: 'Habitare Inmobiliaria', address: 'Avenida Santa Teresa 1234, Asunción, Paraguay', website: SITE, source: 'google_maps',
    phone: '+595 21 555123', phones: [{ e164: '+59521555123', display: '+595 21 555123', source: 'listing' }, { e164: '+595983999888', display: '+595 983 999888', source: 'website' }],
    whatsapp: ['+595981444555'],
    emails: [
      { email: 'avenida.santa@habitare.com.py', source: 'pattern', type: 'personal' },
      { email: 'info@habitare.com.py', source: 'website', page: SITE, type: 'generic' },
      { email: 'old@habitare.com.py', source: 'website', type: 'personal', status: 'invalid' },
    ],
    decisionMaker: { name: 'Avenida Santa Teresa', title: 'principal', email: 'avenida.santa@habitare.com.py', emailStatus: 'unverified', emailSource: 'pattern-guess' },
    socials: { facebook: 'https://facebook.com/habitarepy' },
  });
  const fresh = () => ({
    business: 'Habitare Inmobiliaria', website: SITE, source: 'google_maps', phone: '+595 21 555123',
    phones: [{ e164: '+59521555123', display: '+595 21 555123', source: 'listing' }], whatsapp: [], emails: [],
    decisionMaker: { name: 'María González', title: 'Fundadora', role: 'Founder', confirmed: false, email: null },
    socials: { instagram: 'https://instagram.com/habitare', linkedinPeople: [] }, notes: [], engine: { kind: 'business' },
  });

  it('keeps real facts, drops the guessed owner email and the wrong old owner', () => {
    const m = mergeReenriched(oldLead(), fresh());
    expect(m.decisionMaker.name).toBe('María González');
    expect(m.decisionMaker.email).toBeNull();
    expect(m.phones.map((p) => p.e164)).toEqual(['+59521555123', '+595983999888']);
    expect(m.whatsapp).toEqual(['+595981444555']);
    expect(m.emails.map((e) => e.email)).toEqual(['info@habitare.com.py']);
    expect(m.email).toBe('info@habitare.com.py');
    expect(m.socials).toMatchObject({ facebook: 'https://facebook.com/habitarepy', instagram: 'https://instagram.com/habitare' });
    expect(m.reenrich).toMatchObject({ ownerBefore: 'replaced', guessedEmailDropped: true });
    expect(JSON.stringify(m)).not.toContain('avenida.santa@');
  });
  it('an old owner nobody confirms again is removed, not kept', () => {
    const m = mergeReenriched(oldLead(), { ...fresh(), decisionMaker: null });
    expect(m.decisionMaker).toBeNull();
    expect(m.reenrich.ownerBefore).toBe('removed');
  });
  it('an owner email published on the site for the same person is kept', () => {
    const old = { ...oldLead(), decisionMaker: { name: 'María González', email: 'maria@habitare.com.py', emailSource: 'website', emailStatus: 'found' }, emails: [{ email: 'maria@habitare.com.py', source: 'website', page: `${SITE}/nosotros`, type: 'personal' }] };
    const m = mergeReenriched(old, fresh());
    expect(m.decisionMaker).toMatchObject({ email: 'maria@habitare.com.py', emailSource: 'published', emailUrl: `${SITE}/nosotros` });
    expect(m.reenrich).toMatchObject({ ownerBefore: 'same', guessedEmailDropped: false });
  });
});
