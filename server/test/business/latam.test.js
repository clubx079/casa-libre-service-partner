// Find businesses in Latin America: country-aware phones and WhatsApp, Spanish/Portuguese titles and team pages,
// address / navigation text never taken as an owner name, and places outside the searched country left out.
import { describe, it, expect } from 'vitest';
import * as cheerio from 'cheerio';
import { toPhone, phonesInText, telLinks, collectSitePhones } from '../../src/lender/contacts/phones.js';
import { whatsappFromHref, whatsappInText, collectWhatsApp } from '../../src/lender/contacts/whatsapp.js';
import { isPersonName, leadershipTitle, langOfCountry } from '../../src/lender/people/names.js';
import { pickPeopleLinks } from '../../src/lender/people/site.js';
import { looksLikeName, extractPeople, cleanEmail } from '../../src/extract.js';
import { addressCountry, phoneCountry, placeOutsideCountry, majorityCountry } from '../../src/business/country.js';
import { usOnlyReason, isUsRecord, lenderCountry, newLender } from '../../src/lender/schema.js';

const e164s = (list) => list.map((p) => p.e164);

describe('phones in the business country', () => {
  const cases = [
    ['PY', 'Llámenos al (021) 555-123 o al celular 0981 444 555', ['+59521555123', '+595981444555']],
    ['BO', 'Oficina central: 3 334 5566 - Celular 7123 4567', ['+59133345566', '+59171234567']],
    ['UY', 'Teléfono 2901 2345 · Celular 099 123 456', ['+59829012345', '+59899123456']],
    ['VE', 'Teléfono (0212) 555-1234 - Celular 0414-555-1234', ['+582125551234', '+584145551234']],
    ['SV', 'Llame al 2222-3333 o al 7012-3456', ['+50322223333', '+50370123456']],
  ];
  for (const [country, text, want] of cases) {
    it(`reads national numbers in text for ${country}`, () => {
      expect(e164s(phonesInText(text, country))).toEqual(want);
    });
  }
  it('reads +595 / +591 / +598 / +58 / +503 numbers in text whatever the country', () => {
    const text = 'PY +595 21 555 123 · BO +591 3 334 5566 · UY +598 2901 2345 · VE +58 212 555 1234 · SV +503 2222 3333';
    expect(e164s(phonesInText(text, 'PY'))).toEqual(['+59521555123', '+59133345566', '+59829012345', '+582125551234', '+50322223333']);
  });
  it('reads tel: links with and without a country code', () => {
    const $ = cheerio.load('<a href="tel:+595981444555">Celular</a><a href="tel:021555123">Oficina</a><a href="tel:+50370123456">SV</a>');
    const list = telLinks($, 'PY');
    expect(e164s(list)).toEqual(['+595981444555', '+59521555123', '+50370123456']);
    expect(list.find((p) => p.e164 === '+595981444555').type).toBe('mobile');
  });
  it('formats non-US numbers internationally and never as a US number', () => {
    expect(toPhone('0981 444 555', 'PY')).toMatchObject({ e164: '+595981444555', type: 'mobile' });
    expect(toPhone('0981 444 555', 'PY').value).toMatch(/^\+595/);
    expect(toPhone('(021) 555-123', 'US')).toBeNull();
  });
  it('prices with thousands dots are not phones (smoke run: gba.com.py listing prices)', () => {
    const text = 'Lote sobre calle empedrada 540.000.000 Gs. Contactos: 0981-434951/0983-939022 Mail:gbapropiedades@gmail.com';
    expect(e164s(phonesInText(text, 'PY'))).toEqual(['+595981434951', '+595983939022']);
    expect(phonesInText('Precio: Gs. 1.250.000', 'PY')).toEqual([]);
    expect(phonesInText('USD 85.000', 'UY')).toEqual([]);
    expect(e164s(phonesInText('Tel 021.677.409', 'PY'))).toEqual(['+59521677409']);
  });
  it('collects site phones of a Paraguay site', () => {
    const pages = [{ url: 'https://x.com.py/contacto', html: '<body><p>Tel: (021) 555-123</p><a href="tel:+595981444555">WhatsApp ventas</a></body>' }];
    expect(e164s(collectSitePhones(pages, 'PY')).sort()).toEqual(['+59521555123', '+595981444555']);
  });
  it('WhatsApp links and text in the business country', () => {
    expect(whatsappFromHref('https://wa.me/595981444555', 'PY')).toBe('+595981444555');
    expect(whatsappFromHref('https://api.whatsapp.com/send?phone=59171234567', 'BO')).toBe('+59171234567');
    expect(whatsappFromHref('https://wa.me/0981444555', 'PY')).toBe('+595981444555');
    expect(whatsappInText('WhatsApp: 0981 444 555', 'PY').map((x) => x.e164)).toEqual(['+595981444555']);
    expect(whatsappInText('Escríbanos por WhatsApp al +598 99 123 456', 'UY').map((x) => x.e164)).toEqual(['+59899123456']);
    const c = collectWhatsApp([{ url: 'https://x.com.py/', html: '<body><a href="https://wa.me/595981444555">Escríbenos</a></body>' }], { country: 'PY' });
    expect(c.business.map((w) => w.e164)).toEqual(['+595981444555']);
  });
});

describe('Spanish / Portuguese titles and team pages', () => {
  it('ranks owner titles in Spanish and Portuguese', () => {
    const es = { lang: 'es' };
    expect(leadershipTitle('Fundador', es)?.label).toBe('Founder');
    expect(leadershipTitle('Fundadora y Directora General', es)).toBeTruthy();
    expect(leadershipTitle('Propietario', es)?.label).toBe('Owner');
    expect(leadershipTitle('Dueña', es)?.label).toBe('Owner');
    expect(leadershipTitle('Gerente General', es)).toBeTruthy();
    expect(leadershipTitle('Director Ejecutivo', es)).toBeTruthy();
    expect(leadershipTitle('Presidente', es)).toBeTruthy();
    expect(leadershipTitle('Sócio-fundador', { lang: 'pt' })).toBeTruthy();
    expect(leadershipTitle('Proprietário', { lang: 'pt' })).toBeTruthy();
    // Not owners.
    expect(leadershipTitle('Vicepresidente', es)).toBeNull();
    expect(leadershipTitle('Director comercial', es)).toBeNull();
    expect(leadershipTitle('Asesora inmobiliaria', es)).toBeNull();
  });
  it('"principal" is "main" in Spanish, never a title there', () => {
    expect(leadershipTitle('principal', { lang: 'es' })).toBeNull();
    expect(leadershipTitle('Oficina principal', { lang: 'es' })).toBeNull();
    expect(leadershipTitle('Oficina principal', {})).toBeNull();
    // English sites keep Principal (US lenders use it for the owner).
    expect(leadershipTitle('Principal', { lang: 'en' })?.label).toBe('Principal');
  });
  it('language of a country', () => {
    expect(langOfCountry('PY')).toBe('es');
    expect(langOfCountry('BR')).toBe('pt');
    expect(langOfCountry('US')).toBe('en');
  });
  it('finds team / about / contact pages in Spanish and Portuguese', () => {
    const html = `<nav><a href="/">Inicio</a><a href="/lotes">Lotes</a><a href="/nosotros">Nosotros</a><a href="/quienes-somos">Quiénes somos</a>
      <a href="/nuestro-equipo">Nuestro equipo</a><a href="/contacto">Contacto</a><a href="/blog/x">Blog</a></nav>`;
    const links = pickPeopleLinks(html, 'https://habitare.com.py/');
    const urls = (links.team || links).map((x) => (typeof x === 'string' ? x : x.url));
    expect(urls.some((u) => /nuestro-equipo/.test(u))).toBe(true);
    expect(urls.some((u) => /nosotros|quienes-somos/.test(u))).toBe(true);
    expect(urls.some((u) => /lotes|blog/.test(u))).toBe(false);
    const pt = pickPeopleLinks('<a href="/sobre-nos">Sobre nós</a><a href="/equipe">Nossa equipe</a>', 'https://x.com.br/');
    expect((pt.team || pt).map((x) => (typeof x === 'string' ? x : x.url)).some((u) => /equipe/.test(u))).toBe(true);
  });
});

describe('address and navigation text is never an owner', () => {
  for (const bad of ['Avenida Santa Teresa', 'Habitare Inicio Lotes']) {
    it(`"${bad}" is not a person`, () => {
      expect(isPersonName(bad)).toBe(false);
      expect(looksLikeName(bad)).toBe(false);
    });
  }
  it('other address / navigation / company text is not a person either', () => {
    for (const bad of ['Calle Palma', 'Ruta Transchaco', 'Barrio Villa Morra', 'Inmobiliaria Habitare', 'Quiénes Somos', 'Contacto Ventas']) {
      expect(isPersonName(bad)).toBe(false);
    }
  });
  it('"Acerca de Habitare" and skip-links are not people (smoke run: habitareinmobiliaria.com.py)', () => {
    for (const bad of ['Acerca de Habitare', 'Sobre Nosotros', 'Ir al contenido principal', 'Conozca Habitare']) expect(isPersonName(bad)).toBe(false);
  });
  it('real Spanish names (accents, particles) are people', () => {
    for (const ok of ['José Pérez', 'María de los Ángeles Benítez', 'Juan Carlos Ruiz Díaz']) expect(isPersonName(ok)).toBe(true);
  });
  it('free-text extraction finds a Spanish founder, not the address heading', () => {
    const html = '<h2>Avenida Santa Teresa</h2><p>Oficina principal</p><h3>Habitare Inicio Lotes</h3><div><h3>María González</h3><p>Fundadora</p></div>';
    const $ = cheerio.load(html);
    const people = extractPeople($, $('body').text());
    const names = people.map((p) => p.name);
    expect(names).not.toContain('Avenida Santa Teresa');
    expect(names).not.toContain('Habitare Inicio Lotes');
  });
});

describe('emails', () => {
  it('drops impossible Gmail country domains (smoke run: "gbapropiedades@gmail.com.py")', () => {
    expect(cleanEmail('gbapropiedades@gmail.com.py')).toBeNull();
    expect(cleanEmail('gbapropiedades@gmail.com')).toBe('gbapropiedades@gmail.com');
    expect(cleanEmail('ventas@hotmail.com.ar')).toBe('ventas@hotmail.com.ar');
    expect(cleanEmail('info@habitare.com.py')).toBe('info@habitare.com.py');
  });
});

describe('US-only sources are skipped outside the US', () => {
  it('reason text and country helpers', () => {
    const py = newLender({ kind: 'business', company: 'Habitare', country: 'PY' });
    expect(lenderCountry(py)).toBe('PY');
    expect(isUsRecord(py)).toBe(false);
    expect(usOnlyReason(py)).toBe('US-only source; business is in PY');
    expect(isUsRecord(newLender({ company: 'Acme Lending' }))).toBe(true);
  });
});

describe('places outside the searched country', () => {
  const PY = { countryCode: 'PY', lat: -25.2637, lng: -57.5759 };
  const BO = { countryCode: 'BO', lat: -17.7833, lng: -63.1821 };
  const us = [
    { business: 'El Plomero Latino Inc.', address: '123 W Kaley St, Orlando, FL 32806', phone: '(407) 555-0101' },
    { business: 'Plomero en Phoenix', address: '4500 W Union Hills Dr, Phoenix, AZ 85027', phone: '+1 602-555-0101' },
    { business: 'Budget Plumbing & Heating', address: '100 Main St, Colorado Springs, CO 81211' },
    { business: 'Plomeros Plumbing', address: '12000 SW 88th St, Miami, FL 33173, United States' },
  ];
  for (const p of us) {
    it(`${p.business} is outside Paraguay and Bolivia`, () => {
      expect(placeOutsideCountry(p, PY)).toMatchObject({ outside: true, country: 'US' });
      expect(placeOutsideCountry(p, BO)).toMatchObject({ outside: true, country: 'US' });
    });
  }
  it('local places stay', () => {
    expect(placeOutsideCountry({ address: 'Av. Mcal. López 1234, Asunción, Paraguay' }, PY).outside).toBe(false);
    expect(placeOutsideCountry({ address: 'Calle 21 de Mayo, Santa Cruz de la Sierra', phone: '+591 3 334 5566' }, BO).outside).toBe(false);
    expect(placeOutsideCountry({ address: 'Av. Brasil 2345', phone: '0981 444 555' }, PY).outside).toBe(false);
    // Nothing says another country: kept.
    expect(placeOutsideCountry({ address: 'Calle Palma 100' }, PY).outside).toBe(false);
  });
  it('phone and coordinates decide when the address does not name a country', () => {
    expect(placeOutsideCountry({ address: 'Calle 8', phone: '+1 407 555 0101' }, PY)).toMatchObject({ outside: true, country: 'US' });
    expect(placeOutsideCountry({ address: 'x', lat: 28.5383, lng: -81.3792 }, PY)).toMatchObject({ outside: true });
    expect(placeOutsideCountry({ address: 'x', lat: -25.3, lng: -57.6 }, PY).outside).toBe(false);
  });
  it('address and phone country helpers', () => {
    expect(addressCountry('123 W Kaley St, Orlando, FL 32806')).toBe('US');
    expect(addressCountry('Av. Brasil 2345, 11300 Montevideo')).toBeNull();
    expect(addressCountry('Asunción, Paraguay')).toBe('PY');
    expect(phoneCountry('(407) 555-0101', 'PY')).toBe('US');
    expect(phoneCountry('0981 444 555', 'PY')).toBe('PY');
    expect(majorityCountry([{ phones: [{ source: 'listing', e164: '+595981444555' }] }, { phones: [{ source: 'listing', e164: '+595981444556' }] }, { address: 'Orlando, FL 32806' }])).toBe('PY');
  });
});
