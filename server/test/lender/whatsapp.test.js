import { describe, it, expect } from 'vitest';
import { whatsappFromHref, whatsappInText, pageWhatsApp, collectWhatsApp, normalizeWhatsApp } from '../../src/lender/contacts/whatsapp.js';
import { applyGrokItem, taskText } from '../../src/lender/grok.js';
import { CSV_COLUMNS, dialerFields } from '../../src/lender/export.js';
import { analyzeSite } from '../../src/lender/signals/site.js';
import { chooseDecisionMaker } from '../../src/lender/people/index.js';

describe('WhatsApp detection', () => {
  it('reads wa.me, api.whatsapp.com and whatsapp:// links', () => {
    expect(whatsappFromHref('https://wa.me/13055551212')).toBe('+13055551212');
    expect(whatsappFromHref('https://api.whatsapp.com/send?phone=+13055551212&text=hi')).toBe('+13055551212');
    expect(whatsappFromHref('whatsapp://send?phone=13055551212')).toBe('+13055551212');
    expect(whatsappFromHref('https://wa.me/')).toBeNull();
    expect(whatsappFromHref('https://example.com/13055551212')).toBeNull();
  });
  it('reads "WhatsApp: +1 ..." text but not a Washington address', () => {
    expect(whatsappInText('Call or WhatsApp: (305) 555-1212 today').map((x) => x.e164)).toEqual(['+13055551212']);
    expect(whatsappInText('Text or WhatsApp us at +1 305 555 1213')[0].e164).toBe('+13055551213');
    expect(whatsappInText('Seattle, WA (206) 555-1212')).toEqual([]);
    expect(whatsappInText('Office: (305) 555-1212')).toEqual([]);
  });
  it('ties a number to the owner only inside the owner card', () => {
    const html = `<body><div class="team"><div class="card"><h3>Ann Fox</h3><p>Founder</p><a href="https://wa.me/13055550001">Chat</a></div>
      <div class="card"><h3>Bob Lee</h3><p>Loan officer</p><a href="https://wa.me/13055550002">Chat</a></div></div>
      <footer><a href="https://wa.me/13055550003">WhatsApp us</a></footer></body>`;
    const page = { url: 'https://acme.com/team', html };
    const list = pageWhatsApp(page, [{ name: 'Ann Fox' }, { name: 'Bob Lee' }]);
    expect(list.find((w) => w.e164 === '+13055550001').person).toBe('Ann Fox');
    expect(list.find((w) => w.e164 === '+13055550003').person).toBeNull();
    const c = collectWhatsApp([page], { dm: { name: 'Ann Fox' }, people: [{ name: 'Bob Lee' }] });
    expect(c.owner).toMatchObject({ e164: '+13055550001', url: 'https://acme.com/team', source: 'website', who: 'Ann Fox' });
    expect(c.business.map((w) => w.e164).sort()).toEqual(['+13055550002', '+13055550003']);
    expect(c.business.find((w) => w.e164 === '+13055550002').who).toBe('Bob Lee');
    // Without a decision maker nothing is the owner's.
    expect(collectWhatsApp([page]).owner).toBeNull();
  });
  it('gives old string entries the object shape', () => {
    expect(normalizeWhatsApp(['+13055551212', { value: '(305) 555-1212', e164: '+13055551212' }], 'https://a.com')).toEqual([{ value: '(305) 555-1212', e164: '+13055551212', source: 'website', url: 'https://a.com' }]);
  });
  it('the signals site check keeps WhatsApp numbers with their page', () => {
    const html = '<html><head><meta name="viewport" content="width=device-width"></head><body><p>' + 'We fund fix and flip loans. '.repeat(40) + '</p><a href="https://wa.me/13055551212">WhatsApp</a></body></html>';
    const r = analyzeSite({ pages: [{ kind: 'home', url: 'https://acme.com/', html, status: 200 }] });
    expect(r.whatsapp).toEqual([{ value: '(305) 555-1212', e164: '+13055551212', url: 'https://acme.com/', how: 'link' }]);
  });
});

describe('Grok owner WhatsApp', () => {
  const lender = () => ({ id: 'acme.com', company: 'Acme', decisionMaker: { name: 'Ann Fox', title: 'Founder', confirmed: false, sources: [{ source: 'website', url: 'https://acme.com/team' }] }, contacts: { owner: { email: null, phone: null }, business: { emails: [], phones: [], whatsapp: [] } } });
  it('asks for it and says what is missing', () => {
    const t = taskText([lender()]);
    expect(t).toContain('ownerWhatsapp');
    expect(t).toContain('still missing: owner email, owner direct phone, owner WhatsApp, owner LinkedIn');
  });
  it('stores only a number seen on a cited page, for the agreed owner', () => {
    const l = lender();
    applyGrokItem(l, { ref: 'acme.com', decisionMakerAgrees: true, ownerWhatsapp: '+1 305 555 1212', ownerWhatsappSourceUrl: 'https://acme.com/contact' });
    expect(l.contacts.owner.whatsapp).toMatchObject({ e164: '+13055551212', source: 'grok_published', url: 'https://acme.com/contact' });
    const l2 = lender();
    applyGrokItem(l2, { ref: 'acme.com', ownerWhatsapp: '+1 305 555 1212' });
    expect(l2.contacts.owner.whatsapp).toBeUndefined();
    expect(l2.notes.join(' ')).toMatch(/without a source page/);
  });
  it('exports WhatsApp columns', () => {
    const l = { ...lender(), contacts: { owner: { whatsapp: { value: '(305) 555-1212', e164: '+13055551212', url: 'https://acme.com/team' } }, business: { whatsapp: ['+13055550003'] } } };
    const cols = Object.fromEntries(CSV_COLUMNS.map(([h, f]) => [h, f(l, dialerFields(l))]));
    expect(cols.WhatsApp).toBe('+13055551212; +13055550003');
    expect(cols['Owner WhatsApp']).toBe('+13055551212');
    expect(cols['WhatsApp Source']).toBe('https://acme.com/team');
  });
});

describe('hand research never confirms an owner on its own', () => {
  it('manual list + website = one confirming family', () => {
    const l = { company: 'Acme', domain: 'acme.com', people: [{ name: 'Ann Fox', title: 'Founder', sources: [{ source: 'hamza_manual_2026_12_10', url: 'https://acme.com/about', detail: 'Founder' }, { source: 'website', url: 'https://acme.com/about', detail: 'Founder' }] }] };
    const r = chooseDecisionMaker(l);
    expect(r.dm.name).toBe('Ann Fox');
    expect(r.dm.confirmed).toBe(false);
  });
});
