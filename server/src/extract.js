import * as cheerio from 'cheerio';
import { decodeHTML } from 'entities';
import { findPhoneNumbersInText, parsePhoneNumberFromString } from 'libphonenumber-js/max';

// ---------- emails ----------

const EMAIL_RE = /[A-Za-z0-9._%+\-]{1,64}@[A-Za-z0-9.\-]{1,190}\.[A-Za-z]{2,24}/g;
const JUNK_EMAIL_DOMAINS = /(^|\.)(example\.(com|org|net)|domain\.com|email\.com|yourdomain\.com|yoursite\.com|website\.com|company\.com|sentry\.io|sentry-next\.wixpress\.com|wixpress\.com|sentry\.wixpress\.com|godaddy\.com|mysite\.com|test\.com|sample\.com|address\.com)$/i;
const FILE_EXT = /\.(png|jpe?g|gif|svg|webp|avif|ico|css|js|mjs|json|pdf|mp4|webm|woff2?|ttf)$/i;
const GENERIC_LOCALS = new Set([
  'info', 'contact', 'hello', 'hi', 'office', 'admin', 'support', 'sales', 'enquiries', 'enquiry', 'inquiries',
  'inquiry', 'reception', 'team', 'mail', 'email', 'booking', 'bookings', 'appointments', 'appointment',
  'frontdesk', 'front.desk', 'billing', 'accounts', 'accounting', 'help', 'careers', 'jobs', 'hr', 'marketing',
  'noreply', 'no-reply', 'donotreply', 'webmaster', 'service', 'services', 'customerservice', 'orders', 'order',
  'general', 'studio', 'press', 'media', 'privacy', 'legal', 'feedback', 'schedule', 'scheduling', 'care',
  'patients', 'clinic', 'hola', 'kontakt', 'welcome', 'dental', 'shop', 'store', 'events', 'membership',
]);

export function decodeCfEmail(hex) {
  const key = parseInt(hex.slice(0, 2), 16);
  let out = '';
  for (let i = 2; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ key);
  return out;
}

export function deobfuscate(text) {
  return text
    .replace(/\s*[\[\(\{<]\s*(at|@)\s*[\]\)\}>]\s*/gi, '@')
    .replace(/\s*[\[\(\{<]\s*(dot|\.)\s*[\]\)\}>]\s*/gi, '.')
    .replace(/(\w)\s+(?:@|at)\s+(\w[\w-]*)\s+(?:dot|\.)\s+([a-z]{2,10})\b/gi, '$1@$2.$3');
}

export function cleanEmail(raw) {
  let e = String(raw).trim().replace(/^mailto:/i, '').split('?')[0];
  try { e = decodeURIComponent(e); } catch { /* keep raw */ }
  e = e.toLowerCase().replace(/^[^a-z0-9]+/, '').replace(/[^a-z0-9]+$/, '');
  if (!/^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,24}$/.test(e)) return null;
  const [local, domain] = e.split('@');
  if (FILE_EXT.test(e) || JUNK_EMAIL_DOMAINS.test(domain)) return null;
  if (/^[0-9a-f]{20,}$/.test(local)) return null; // tracking ids (sentry etc.)
  if (/@\d+x\./.test(e) || domain.includes('..') || local.length > 64) return null;
  if (/^(user|name|your|yourname|firstname|first\.last|john\.doe|jane\.doe|email)$/.test(local)) return null;
  // Typos like "name@gmail.com.py": Gmail / iCloud have no country domains, so the mail can never arrive.
  if (/^(gmail|googlemail|icloud|me|mac)\.com\.[a-z]{2}$/.test(domain)) return null;
  return e;
}

export function isGenericEmail(email) {
  const local = email.split('@')[0];
  return GENERIC_LOCALS.has(local) || /^(info|contact|hello|office|admin|support|sales|booking)[\d._-]/.test(local);
}

export function extractEmails(html, text) {
  const found = new Set();
  const $ = typeof html === 'string' ? cheerio.load(html) : html;
  $('a[href]').each((_, a) => {
    const href = $(a).attr('href') || '';
    if (!/^\s*mailto:/i.test(href)) return;
    const e = cleanEmail(href.trim());
    if (e) found.add(e);
  });
  $('[data-cfemail]').each((_, el) => {
    const e = cleanEmail(decodeCfEmail($(el).attr('data-cfemail') || ''));
    if (e) found.add(e);
  });
  $('a[href*="/cdn-cgi/l/email-protection#"]').each((_, a) => {
    const hex = ($(a).attr('href') || '').split('#')[1];
    if (hex) { const e = cleanEmail(decodeCfEmail(hex)); if (e) found.add(e); }
  });
  const sources = [deobfuscate(text || pageText($)), typeof html === 'string' ? html : ''];
  for (const src of sources) {
    for (const m of src.matchAll(EMAIL_RE)) {
      const e = cleanEmail(m[0]);
      if (e) found.add(e);
    }
  }
  return [...found];
}

// ---------- phones ----------

export function normalizePhone(raw, country) {
  const p = parsePhoneNumberFromString(String(raw), country || undefined);
  if (!p || !p.isValid()) return null;
  return { e164: p.number, display: p.formatInternational(), type: p.getType() || null, country: p.country || null };
}

export function extractPhones($, text, country) {
  const out = new Map();
  const add = (p, source) => { if (p && !out.has(p.e164)) out.set(p.e164, { ...p, source }); };
  $('a[href]').each((_, a) => {
    const href = ($(a).attr('href') || '').trim();
    if (/^tel:/i.test(href)) add(normalizePhone(href.slice(4).replace(/%20/g, ''), country), 'tel-link');
  });
  for (const m of findPhoneNumbersInText(text || '', { defaultCountry: country || undefined, v2: true })) {
    if (m.number?.isValid()) add(normalizePhone(m.number.number, country), 'text');
  }
  return [...out.values()];
}

export function extractWhatsApp($) {
  const out = new Set();
  $('a[href*="wa.me/"], a[href*="api.whatsapp.com"], a[href*="whatsapp.com/send"]').each((_, a) => {
    const href = $(a).attr('href') || '';
    const m = href.match(/wa\.me\/\+?(\d{7,15})/) || href.match(/phone=\+?(\d{7,15})/);
    if (m) { const p = normalizePhone('+' + m[1]); if (p) out.add(p.e164); }
  });
  return [...out];
}

// ---------- socials ----------

const SOCIAL_PATTERNS = {
  linkedinCompany: /linkedin\.com\/(company|school|showcase)\/[^/?#"'\s]+/i,
  linkedinPeople: /linkedin\.com\/in\/[^/?#"'\s]+/i,
  facebook: /facebook\.com\/(?!sharer|share|dialog|plugins|tr\b|events\/)[^?#"'\s]+/i,
  instagram: /instagram\.com\/(?!p\/|reel\/|explore\/)[^/?#"'\s]+/i,
  twitter: /(twitter|x)\.com\/(?!intent|share|home|search)[^/?#"'\s]+/i,
  youtube: /youtube\.com\/(channel|c|user|@)[^?#"'\s]*/i,
  tiktok: /tiktok\.com\/@[^/?#"'\s]+/i,
};

export function extractSocials($) {
  const s = { linkedinPeople: new Set() };
  $('a[href]').each((_, a) => {
    const href = ($(a).attr('href') || '').trim();
    for (const [key, re] of Object.entries(SOCIAL_PATTERNS)) {
      const m = href.match(re);
      if (!m) continue;
      const url = 'https://www.' + m[0].replace(/^(www\.)/, '').replace(/\/$/, '');
      if (key === 'linkedinPeople') s.linkedinPeople.add(url);
      else if (!s[key]) s[key] = url;
    }
  });
  return { ...s, linkedinPeople: [...s.linkedinPeople] };
}

// ---------- people (owners / founders / decision makers) ----------

// Spanish / Portuguese titles are included (businesses in Latin America): fundador, dueño, propietario, gerente general...
const TITLE_RANKS = [
  [/\b(co-?\s?founder|founder|founding (partner|director)|co-?fundador(a|es|as)?|fundador(a|es|as)?)\b/i, 'Founder', 100],
  [/\b(owner|co-?owner|proprietor|propietari[oa]s?|propriet[aá]ri[oa]|due[ñn][oa]s?|titular|inhaber)\b/i, 'Owner', 95],
  [/\b(ceo|chief executive( officer)?|director[a]? ejecutiv[oa]|diretor[a]? executiv[oa])\b/i, 'CEO', 90],
  [/\b(managing (director|partner)|general manager|director[a]? general|diretor[a]? geral|gerente general|gerente geral|soci[oa] gerente)\b/i, 'Managing Director', 85],
  [/\b(president|president[ea])\b/i, 'President', 82],
  [/\b(principal|senior partner|partner)\b/i, 'Partner', 75],
  [/\b(director|directora|diretor[a]?|head of|chief \w+ officer|cto|coo|cfo|cmo)\b/i, 'Director', 65],
  [/\b(DDS|DMD|MD|DVM|Esq|CPA)\b/, 'Professional', 55],
  [/\b(dentist|orthodontist|physician|surgeon|veterinarian|lawyer|attorney|architect)\b/i, 'Professional', 50],
  [/\b(manager|office manager|practice manager|gerente|administrador[a]?)\b/i, 'Manager', 40],
];

const NAME_STOPWORDS = new Set(('our team meet about the contact us home services service dental family clinic center centre ' +
  'group company inc llc ltd welcome book appointment call today more read learn view new patients privacy policy ' +
  'terms all rights reserved menu office hours location locations care smile best your why choose testimonials reviews ' +
  'blog news gallery faq faqs schedule now get started free consultation click here st street ave avenue suite road ' +
  'monday tuesday wednesday thursday friday saturday sunday january february march april may june july august ' +
  'september october november december austin texas london new york dubai of and for with by to in at on is are ' +
  'associate dentist dentistry doctor general lead senior junior practice hygienist assistant manager owner founder ' +
  'director president partner principal chief officer executive coordinator specialist orthodontist plan wellness ' +
  'insurance financing patient kids children emergency cosmetic implant implants whitening sales marketing support ' +
  'customer account accounts operations head team member staff admin front desk reception receptionist years year ' +
  'since experience major roofing plumbing construction estimator inspector project managing co-founder cofounder ' +
  'business real estate property properties broker agent consultant attorneys lawyers law firm trusted monthly ' +
  'payment basis legal injury personal free ideal borrower profile income client clients alabama alaska arizona ' +
  'arkansas california colorado connecticut delaware florida hawaii idaho illinois indiana iowa kansas kentucky ' +
  'louisiana maine maryland massachusetts michigan minnesota mississippi missouri montana nebraska nevada ohio ' +
  'oklahoma oregon pennsylvania tennessee utah vermont wisconsin wyoming jersey block technical data national big access site ' +
  // Spanish / Portuguese site words: street addresses ("Avenida Santa Teresa"), menus and page titles ("Habitare Inicio
  // Lotes"), titles and places. Compared without accents.
  'avenida av avda calle ruta barrio edificio edif pasaje carretera autopista esquina piso sucursal sucursales oficina ' +
  'oficinas local locales galeria shopping paseo km kilometro rua travessa estrada bairro ' +
  'inicio lote lotes propiedad propiedades inmueble inmuebles contacto contactanos contactenos nosotros quienes somos ' +
  'sobre servicio servicios proyecto proyectos venta ventas alquiler alquileres noticias menu ver mas leer buscar empresa ' +
  'equipo historia mision vision valores tasaciones inversiones departamentos terrenos casas comerciales financiamiento ' +
  'preguntas frecuentes ingresar registrarse carrito tienda producto productos catalogo ofertas promociones novedades ' +
  'eventos trabaja ubicacion horarios bienvenido bienvenidos principal inmobiliaria constructora desarrolladora ' +
  'administradora agencia asuncion paraguay bolivia uruguay venezuela salvador montevideo caracas ciudad ' +
  'fundador fundadora cofundador cofundadora propietario propietaria dueno duena gerente presidente presidenta directora ' +
  'director administrador titular socio socia').split(' '));

const NAME_TOKEN = /^(?:[A-ZÀ-ÖØ-Þ][a-zß-öø-ÿ'’\-]{1,20}|[A-Z]\.|Mc[A-Z][a-z]+|O'[A-Z][a-z]+)$/;
// Lowercase name particles inside Spanish / Portuguese / Dutch names ("María de los Ángeles Pérez").
const NAME_PARTICLE = /^(de|del|la|las|los|da|do|dos|das|y|e|van|von|der)$/;
const plain = (t) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\.$/, '');

export function looksLikeName(s) {
  if (!s) return false;
  const cleaned = s.replace(/^(dr|mr|mrs|ms|miss|prof)\.?\s+/i, '').replace(/,?\s+(jr|sr|ii|iii|iv)\.?$/i, '').trim();
  const all = cleaned.split(/\s+/);
  // Particles only between name words, never first or last.
  const tokens = all.filter((t, i) => !(i > 0 && i < all.length - 1 && NAME_PARTICLE.test(t)));
  if (tokens.length < 2 || tokens.length > 4 || all.length > 6) return false;
  if (!tokens.every((t) => NAME_TOKEN.test(t))) return false;
  if (tokens.some((t) => NAME_STOPWORDS.has(plain(t)))) return false;
  if (tokens.filter((t) => t.length > 2).length < 2) return false;
  if (new Set(tokens.map((t) => t.toLowerCase())).size < tokens.length) return false; // "Graham Paul Graham"
  return true;
}

export function titleRank(title) {
  if (!title || /[?{}<>]/.test(title)) return null;
  for (const [re, label, rank] of TITLE_RANKS) if (re.test(title)) return { label, rank };
  return null;
}

function cleanName(s) {
  return s.replace(/\s+/g, ' ').replace(/^(dr|mr|mrs|ms|miss|prof)\.?\s+/i, (m) => m.trim().replace(/\.?$/, '. ')).trim()
    .replace(/,?\s+(dds|dmd|md|do|dvm|phd|esq|cpa|mba)\.?(,.*)?$/i, '').trim();
}

export function splitName(full) {
  const parts = full.replace(/^(dr|mr|mrs|ms|miss|prof)\.?\s+/i, '').split(/\s+/).filter((p) => !/^[A-Z]\.$/.test(p));
  return { first: parts[0] || '', last: parts.length > 1 ? parts[parts.length - 1] : '' };
}

export function extractPeople($, text) {
  const people = new Map();
  const add = (name, title, source) => {
    name = cleanName(name || '');
    if (!looksLikeName(name)) return;
    const r = titleRank(title || '') || (/^dr\.?\s/i.test(name) ? { label: 'Doctor', rank: 55 } : null);
    if (!r) return;
    const key = name.toLowerCase().replace(/^dr\.?\s+/, '');
    const prev = people.get(key);
    // Drop the person's own name if it leaked into the title ("Jane Doe Owner").
    const cleanTitle = (title || r.label)
      // Cut off contact details that run into the title: "Founder Call/text: 312... a@b.com"
      .split(/\s+(?:call|text|phone|tel|email|e-mail)\b|\s+[+(]?\d[\d\s().-]{6,}|\s+\S+@\S+/i)[0]
      .replace(name, '').replace(name.replace(/^dr\.?\s+/i, ''), '').replace(/^[\s,|/–—-]+|[\s,|/–—-]+$/g, '').trim() || r.label;
    // Same person named with a second role elsewhere on the page ("Managing Partner" card + "co-founded" in
    // the story): keep both roles so a co-founder who also runs the firm is not tied with a silent co-founder.
    const both = (a, b) => (prev && prev.role !== r.label && !a.toLowerCase().includes(b.toLowerCase()) ? `${a} & ${b}` : a).slice(0, 80);
    if (!prev || prev.rank < r.rank) people.set(key, { name, title: both(cleanTitle, prev?.title || ''), role: r.label, rank: r.rank, source });
    else prev.title = both(prev.title, cleanTitle);
  };
  const textOf = (el) => $(el).find('*').addBack().not('script,style,noscript').contents().filter((_, n) => n.type === 'text').map((_, n) => n.data).get().join(' ').replace(/\s+/g, ' ').trim();

  // 1. JSON-LD structured data
  $('script[type="application/ld+json"]').each((_, s) => {
    let data;
    try { data = JSON.parse($(s).contents().text()); } catch { return; }
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) return node.forEach(walk);
      for (const key of ['founder', 'founders', 'employee', 'employees', 'member', 'members', 'author', 'owner']) {
        const v = node[key];
        const list = Array.isArray(v) ? v : v ? [v] : [];
        for (const p of list) {
          if (typeof p === 'string') add(p, key === 'author' ? '' : key, 'json-ld');
          else if (p?.name) add(p.name, p.jobTitle || (key.startsWith('founder') ? 'Founder' : key === 'owner' ? 'Owner' : ''), 'json-ld');
        }
      }
      if (node['@type'] === 'Person' && node.name) add(node.name, node.jobTitle || '', 'json-ld');
      Object.values(node).forEach(walk);
    };
    walk(data);
  });

  // 2. Team cards: a short "title" element next to a short "name" element
  // Linear pass: only elements that directly hold a short title-like text node are considered.
  const titleEls = new Set();
  $('body *').each((_, el) => {
    if (/^(script|style|noscript|svg|form|nav|select|button|label)$/i.test(el.tagName || '')) return;
    for (const c of el.children || []) {
      if (c.type !== 'text') continue;
      const s = c.data.trim();
      if (s && s.length <= 70 && titleRank(s)) { titleEls.add(el); break; }
    }
  });
  for (const el of titleEls) {
    const $el = $(el);
    if ($el.children().length > 3 || $el.closest('form,label,select,button,nav').length) continue;
    const t = textOf(el);
    if (!t || t.length > 70 || !titleRank(t)) continue;
    const candidates = [$el.prev(), $el.parent().prev(), $el.parent().children().first(), $el.parent().parent().find('h2,h3,h4,h5,strong').first()];
    for (const c of candidates) {
      if (!c?.length || c.text().length > 200) continue;
      const n = textOf(c[0]);
      if (n && n !== t && n.length < 50 && looksLikeName(cleanName(n))) { add(n, t, 'team-card'); break; }
    }
  }

  // 3. Headings like "Dr. Jane Doe" on team/bio pages
  $('h1,h2,h3,h4').each((_, el) => {
    const n = $(el).text().replace(/\s+/g, ' ').trim();
    if (/^dr\.?\s/i.test(n) && n.length < 50) add(n, 'Doctor', 'heading');
  });

  // 4. Free text: "Jane Doe, Founder" / "Founder Jane Doe" / "Owner: Jane Doe"
  const NAME = "((?:Dr\\.?\\s)?[A-ZÁÉÍÓÚÑ][a-záéíóúñü'’\\-]+(?:\\s[A-Z]\\.)?(?:\\s[A-ZÁÉÍÓÚÑ][a-záéíóúñü'’\\-]+){1,2})";
  const TITLE = '(co-?founder|founder|owner|co-?owner|ceo|chief executive officer|president|managing director|managing partner|principal|proprietor|[Ff]undador[a]?|[Cc]o-?fundador[a]?|[Pp]ropietari[oa]|[Dd]ue[ñn][oa]|[Pp]resident[ea]|[Gg]erente [Gg]eneral|[Dd]irector[a]? [Gg]eneral)';
  const t = (text || '').replace(/\s+/g, ' ');
  for (const m of t.matchAll(new RegExp(`${NAME}\\s?(?:,|-|–|—|\\||is the|is our|,? our|,? the)\\s?(?:and\\s)?((?:co-?founder|founder|owner|ceo|president|managing director|principal|proprietor|co-?fundador[a]?|fundador[a]?|propietari[oa]|due[ñn][oa]|president[ea]|gerente general|director[a]? general)(?:\\s(?:&|and|y)\\s\\w+)?)`, 'gi'))) add(m[1], m[2], 'text');
  for (const m of t.matchAll(new RegExp(`\\b${TITLE}(?:\\s(?:&|and)\\s\\w+)?\\s?(?:,|:|-|–|—)?\\s?${NAME}`, 'g'))) add(m[2], m[1], 'text');
  // "Jane Doe and John Roe founded ..." -> both are co-founders, not only the name next to the verb.
  for (const m of t.matchAll(new RegExp(`${NAME}\\s(?:and|&)\\s${NAME}\\s(?:co-?)?(?:founded|started|established|opened)\\s`, 'g'))) {
    // The first name can swallow heading words before it ("About Us Jasen Miller"): keep the shortest valid tail.
    const w = m[1].split(' ');
    const first = [2, 3].map((k) => w.slice(-k).join(' ')).find((n) => w.length >= 2 && looksLikeName(n));
    if (first) add(first, 'Co-Founder', 'text');
    add(m[2], 'Co-Founder', 'text');
  }
  for (const m of t.matchAll(new RegExp(`${NAME}\\s(?:founded|started|established|opened)\\s`, 'g'))) add(m[1], 'Founder', 'text');

  return [...people.values()].sort((a, b) => b.rank - a.rank).slice(0, 8);
}

// ---------- links to crawl ----------

const LINK_HINTS = [
  [/\b(about|about-us|our-story|who-we-are|story|history)\b/i, 9],
  [/\b(team|our-team|staff|people|leadership|management|founder|founders|meet|doctors|providers|dentists|attorneys|lawyers|partners)\b/i, 10],
  [/\b(contact|contact-us|get-in-touch|kontakt|contacto|impressum|imprint|legal-notice)\b/i, 8],
  [/\b(location|locations|office|offices)\b/i, 3],
];

export function pickInternalLinks($, baseUrl, max = 5) {
  const base = new URL(baseUrl);
  const host = base.hostname.replace(/^www\./, '');
  const scored = new Map();
  $('a[href]').each((_, a) => {
    const href = $(a).attr('href');
    if (!href || /^(mailto|tel|javascript|#)/i.test(href)) return;
    let u;
    try { u = new URL(href, base); } catch { return; }
    if (!/^https?:$/.test(u.protocol) || u.hostname.replace(/^www\./, '') !== host) return;
    if (FILE_EXT.test(u.pathname) || u.pathname === '/' || u.pathname === base.pathname) return;
    u.hash = '';
    const hay = (u.pathname + ' ' + $(a).text()).toLowerCase().replace(/[_/]+/g, ' ');
    let score = 0;
    for (const [re, s] of LINK_HINTS) if (re.test(hay)) score = Math.max(score, s);
    if (!score) return;
    score -= u.pathname.split('/').filter(Boolean).length; // prefer shallow pages
    const key = u.toString();
    if (!scored.has(key) || scored.get(key) < score) scored.set(key, score);
  });
  return [...scored.entries()].sort((a, b) => b[1] - a[1]).slice(0, max).map(([u]) => u);
}

// Visible text of a page (accepts HTML or a cheerio root). String-based for speed; every tag
// becomes a separator so "Phone</td><td>Email" doesn't turn into "PhoneEmail".
export function pageText(input) {
  let html = typeof input === 'string' ? input : input.html();
  const body = html.search(/<body[\s>]/i);
  if (body > 0) html = html.slice(body);
  const text = html
    .replace(/<(script|style|noscript|svg|iframe|template|form|head)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6]|section|article|header|footer|address|td|dd|dt)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeHTML(text).replace(/[ \t ]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

// ---------- email guessing ----------

const norm = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, '');

export function guessEmails(fullName, domain) {
  const { first, last } = splitName(fullName);
  const f = norm(first), l = norm(last);
  if (!f || !domain) return [];
  const list = l
    ? [`${f}@`, `${f}.${l}@`, `${f}${l}@`, `${f[0]}${l}@`, `${f[0]}.${l}@`, `${f}${l[0]}@`, `${f}_${l}@`, `${l}@`, `${l}.${f}@`, `dr${l}@`]
    : [`${f}@`];
  return [...new Set(list)].map((p) => p + domain);
}

export function rootDomain(url) {
  try { return new URL(url.startsWith('http') ? url : 'http://' + url).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; }
}

// Website hosts that are not the business's own site (no own email domain).
export const NON_OWNED_HOSTS = /(^|\.)(facebook\.com|instagram\.com|linkedin\.com|yelp\.com|google\.com|business\.site|sites\.google\.com|wixsite\.com|linktr\.ee|square\.site|godaddysites\.com|weebly\.com|blogspot\.com|wordpress\.com|tripadvisor\.\w+|booking\.com|healthgrades\.com|zocdoc\.com|vagaro\.com|fresha\.com|booksy\.com|opentable\.com|doordash\.com|ubereats\.com|grubhub\.com)$/i;
