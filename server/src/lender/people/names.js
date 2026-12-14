// Strict person-name and title helpers for the decision-maker stage.
// Unlike enrich/linkedin.js sameName(), first names never match by prefix ("Jo" != "John");
// only a fixed nickname table bridges legal and everyday names (Robert ~ Bob).
import { looksLikeName } from '../../extract.js';

const strip = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
export const normToken = (s) => strip(s).toLowerCase().replace(/[^a-z]/g, '');

const HONORIFIC = /^(dr|mr|mrs|ms|miss|prof|rev)\.?\s+/i;
const SUFFIX = /,?\s+(jr|sr|ii|iii|iv|v|esq|cpa|mba|phd|ph\.d|md|cfa|cmb|cpm|ccim|jd|j\.d)\.?$/i;

const NICK_GROUPS = [
  'robert bob rob bobby robbie', 'william bill will billy liam', 'james jim jimmy jamie', 'michael mike mikey',
  'richard rick rich dick ricky', 'thomas tom tommy', 'joseph joe joey', 'christopher chris', 'daniel dan danny',
  'anthony tony', 'matthew matt', 'steven stephen steve', 'david dave', 'edward ed eddie ted', 'charles chuck charlie',
  'benjamin ben', 'alexander alex', 'nicholas nick', 'andrew andy drew', 'samuel sam', 'jeffrey jeff geoffrey',
  'gregory greg', 'kenneth ken kenny', 'ronald ron', 'donald don', 'timothy tim', 'patrick pat', 'jonathan jon',
  'nathaniel nate nathan', 'zachary zach zack', 'jacob jake', 'joshua josh', 'lawrence larry', 'raymond ray',
  'gerald jerry', 'douglas doug', 'frederick fred', 'leonard leo len', 'jennifer jen jenn jenny', 'elizabeth liz beth betsy',
  'katherine kate kathy katie catherine', 'margaret maggie peggy meg', 'susan sue suzy', 'deborah deb debbie',
  'rebecca becky', 'kimberly kim', 'jessica jess', 'patricia pat patty trish', 'victoria vicky tori', 'christine chris christina',
  'alexandra alex', 'samantha sam', 'abigail abby', 'cynthia cindy', 'pamela pam', 'theodore ted theo', 'vincent vince',
  'philip phil', 'bradley brad', 'gabriel gabe', 'mitchell mitch', 'harold hal harry', 'henry hank harry',
];
const NICK = new Map();
NICK_GROUPS.forEach((g, i) => g.split(' ').forEach((n) => NICK.set(n, [...(NICK.get(n) || []), i])));

/** The first name and its nickname-group forms ("Tony" -> ["Tony", "Anthony"]), the given form first. */
export function firstNameForms(first) {
  const x = normToken(first);
  const out = [String(first || '').trim()];
  for (const g of NICK.get(x) || []) for (const n of NICK_GROUPS[g].split(' ')) if (n !== x) out.push(n.charAt(0).toUpperCase() + n.slice(1));
  return [...new Set(out.filter(Boolean))];
}

export function sameFirstName(a, b) {
  const x = normToken(a); const y = normToken(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const gx = NICK.get(x) || []; const gy = NICK.get(y) || [];
  return gx.some((g) => gy.includes(g));
}

const titleCase = (w) => w.split(/([-'’])/).map((p) => (p.length > 1 || /[a-z]/i.test(p) ? p.charAt(0).toUpperCase() + p.slice(1).toLowerCase() : p)).join('')
  .replace(/^Mc([a-z])/, (_, c) => 'Mc' + c.toUpperCase());

/**
 * Clean a raw person name from any source:
 *  "AGOPIAN, ALEXIS" -> "Alexis Agopian", "Dr. Jane  Q. Doe, MBA" -> "Jane Q. Doe".
 */
export function cleanPersonName(raw) {
  let s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  // Register style "LAST, FIRST M" (only when the part before the comma is a single word or two).
  const comma = s.match(/^([A-Za-z'’\- ]{2,30}),\s*([A-Za-z'’.\- ]{2,40})$/);
  if (comma && !SUFFIX.test(', ' + comma[2]) && comma[1].trim().split(' ').length <= 2) s = `${comma[2].trim()} ${comma[1].trim()}`;
  s = s.replace(HONORIFIC, '');
  for (let i = 0; i < 3; i++) s = s.replace(SUFFIX, '').trim();
  s = s.replace(/\s*\(.*?\)\s*/g, ' ').replace(/[,;]+$/, '').trim();
  const words = s.split(' ').filter(Boolean);
  // All-caps or all-lowercase names get title-cased; mixed case is kept ("DeAngelo", "McKay").
  if (s === s.toUpperCase() || s === s.toLowerCase()) return words.map((w) => (/^[a-z]\.?$/i.test(w) ? w.toUpperCase().replace(/^(\w)$/, '$1.') : titleCase(w))).join(' ');
  return words.join(' ');
}

const COMPANY_WORD = /\b(llc|l\.l\.c|inc|corp|corporation|company|co\.|ltd|lp|llp|pllc|pa|trust|holdings?|capital|lending|funding|financial|mortgage|investments?|partners|group|properties|realty|services|management|ventures|fund|bank|associates|enterprises|registered|agent|agents|incorporating|solutions)\b/i;

// Spanish / Portuguese company words ("Inmobiliaria Habitare S.A.", "Constructora Delta").
const COMPANY_WORD_LATIN = /(?<![\p{L}\p{N}])(s\.?a\.?|s\.?r\.?l\.?|s\.?a\.?c\.?i\.?|ltda|inmobiliaria|constructora|desarrolladora|administradora|consultora|agencia|empresa|compa[ñn][ií]a|grupo|inversiones|propiedades|bienes ra[ií]ces|imobili[aá]ria)(?![\p{L}\p{N}])/iu;
// A street address read as a name ("Avenida Santa Teresa", "Av. Mcal. López", "Calle Palma"): first word only,
// since Torre / Plaza / Paseo are also surnames when they come later.
const ADDRESS_FIRST = /^(avenida|av|avda|calle|ruta|barrio|edificio|edif|torre|plaza|pasaje|carretera|camino|boulevard|bulevar|colonia|residencial|urbanizaci[oó]n|rua|travessa|estrada|km|kil[oó]metro|esquina|local|piso|oficina|sucursal|galer[ií]a|centro|shopping|mall|parque|paseo|autopista|avenue|street|road|blvd|drive|suite|route|highway)\.?$/i;
// Menu items, page titles and section headings read as a name ("Habitare Inicio Lotes"): any word.
const NAV_WORD = /^(inicio|home|lotes?|propiedad(es)?|inmuebles?|contacto|cont[aá]ct[ae]nos|nosotros|qui[eé]nes|somos|servicios?|proyectos?|ventas?|alquiler(es)?|blog|noticias|galer[ií]a|men[uú]|ver|m[aá]s|leer|buscar|equipo|historia|misi[oó]n|visi[oó]n|valores|clientes|tasaciones|departamentos|terrenos|casas|oficinas|locales|comerciales|financiamiento|preguntas|frecuentes|portal|ingresar|registrarse|carrito|tienda|productos?|cat[aá]logo|ofertas|promociones|novedades|eventos|sucursales|ubicaci[oó]n|horarios|bienvenid[oa]s?|acerca|conozca|conoce|conhe[cç]a|sobre|ir|contenido|saltar|skip|principal|fundador[a]?|due[ñn][oa]|propietari[oa]|gerente|president[ea]|director[a]?|administrador[a]?|titular)$/i;

/** A real person's full name: first + last, no company words, not an address, menu item or page title. */
export function isPersonName(name) {
  const n = cleanPersonName(name);
  if (!n || COMPANY_WORD.test(n) || COMPANY_WORD_LATIN.test(n)) return false;
  const words = n.split(' ');
  if (words.some((w) => /^(co|the|our|team|leadership|about|meet|staff|contact|founder|ceo)$/i.test(w))) return false;
  if (ADDRESS_FIRST.test(words[0]) || words.some((w) => NAV_WORD.test(w.replace(/[.,:;]+$/, '')))) return false;
  // extract.js wants middle initials as "A."; "Iain A Whyte" is still a name.
  return looksLikeName(words.map((w) => (/^[A-Z]$/.test(w) ? w + '.' : w)).join(' '));
}

/** { first, last, middle } of a cleaned name. */
export function nameParts(name) {
  const words = cleanPersonName(name).split(' ').filter(Boolean);
  if (words.length < 2) return { first: words[0] || '', last: '', middle: [] };
  return { first: words[0], last: words[words.length - 1], middle: words.slice(1, -1) };
}

/**
 * Same person? Strict: last names equal (hyphenated parts allowed), first names equal or nickname pair,
 * and middle initials must not conflict when both sides have one.
 */
export function sameFullName(a, b) {
  const x = nameParts(a); const y = nameParts(b);
  if (!x.last || !y.last) return false;
  const lx = normToken(x.last); const ly = normToken(y.last);
  const lastOk = lx === ly
    || x.last.split('-').map(normToken).includes(ly)
    || y.last.split('-').map(normToken).includes(lx);
  if (!lastOk) return false;
  // Legal names often lead with an initial: "H. Jack Miller" (filing) is "Jack Miller" (website).
  const initial = (p) => normToken(p.first).length === 1 && p.middle.length;
  if (!sameFirstName(x.first, y.first)) {
    if (initial(x) && !initial(y) && sameFirstName(x.middle[0], y.first)) return true;
    if (initial(y) && !initial(x) && sameFirstName(y.middle[0], x.first)) return true;
    return false;
  }
  const mx = x.middle.map((m) => normToken(m)[0]).filter(Boolean);
  const my = y.middle.map((m) => normToken(m)[0]).filter(Boolean);
  if (mx.length && my.length && mx[0] !== my[0]) return false;
  return true;
}

// ---------- titles ----------

// Register officer codes (Florida Sunbiz and similar) -> readable titles.
const REGISTER_CODES = {
  P: 'President', PRES: 'President', PRESIDENT: 'President', CEO: 'CEO', C: 'Chairman', CHAIRMAN: 'Chairman',
  MGR: 'Manager', MANAGER: 'Manager', MGRM: 'Managing Member', MM: 'Managing Member', MGMR: 'Managing Member',
  AMBR: 'Authorized Member', MBR: 'Member', MEMBER: 'Member', AP: 'Authorized Person', AR: 'Authorized Representative',
  VP: 'Vice President', V: 'Vice President', S: 'Secretary', SEC: 'Secretary', T: 'Treasurer', TR: 'Treasurer',
  D: 'Director', DIR: 'Director', GP: 'General Partner', CFO: 'CFO', COO: 'COO', OWNER: 'Owner',
};

export function expandRegisterTitle(raw) {
  const parts = String(raw || '').toUpperCase().split(/[\s,/&]+/).filter(Boolean);
  if (parts.length && parts.every((p) => REGISTER_CODES[p])) return [...new Set(parts.map((p) => REGISTER_CODES[p]))].join(', ');
  return String(raw || '').replace(/\s+/g, ' ').trim();
}

// Leadership titles per ENGINE.md (owner, founder, CEO, president, managing member/partner, principal).
// LLC "Manager"/"Member" count only when they come from a state register (they are legal roles there).
const LEADERSHIP = [
  [/\bco-?founder\b|\bfounder\b|\bfounding (partner|principal|member)\b/i, 'Founder', 100],
  [/\b(co-?)?owner\b|\bproprietor\b/i, 'Owner', 96],
  [/\bceo\b|\bchief executive\b/i, 'CEO', 92],
  [/\bmanaging (member|partner|principal)\b/i, 'Managing Member', 90],
  [/\bpresident\b/i, 'President', 88],
  [/\bgeneral partner\b/i, 'General Partner', 84],
  [/\bprincipal\b/i, 'Principal', 82],
  [/\bchairman\b|\bchairwoman\b|\bchair of the board\b/i, 'Chairman', 80],
];
const REGISTER_ONLY = [
  [/\bauthorized member\b|^member$|\bsole member\b|^(sole |managing )?member of\b/i, 'Member', 78],
  [/^manager of\b/i, 'Manager', 76],
  [/^manager$|\bllc manager\b/i, 'Manager', 76],
  // Texas franchise-tax reports list LLC owners as "Partner".
  [/^partner$/i, 'Partner', 75],
  [/^executive officer$/i, 'Executive Officer', 74],
];
const NOT_LEADER = /\b(vice|vp|svp|evp|avp|assistant|associate|deputy|former|ex-|retired|intern|executive assistant|loan officer|principal (loan|broker|engineer|consultant|designer|underwriter|account)|of sales|of marketing|of operations|regional|branch)\b/i;

// Spanish / Portuguese leadership titles (businesses in Latin America). JS \b is ASCII-only, so accented words get
// Unicode letter boundaries instead.
const uw = (src) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${src})(?![\\p{L}\\p{N}])`, 'iu');
const LEADERSHIP_LATIN = [
  [uw('co-?fundador(?:a|es|as)?|fundador(?:a|es|as)?'), 'Founder', 100],
  [uw('due[ñn][oa]s?|propietari[oa]s?|propriet[aá]ri[oa]s?'), 'Owner', 96],
  [uw('director[a]? ejecutiv[oa]|diretor[a]? executiv[oa]'), 'CEO', 92],
  [uw('director[a]? general|diretor[a]?[- ]geral|gerente general|gerente geral|soci[oa] (?:gerente|director[a]?|administrador[a]?|mayoritari[oa]|principal)|s[oó]ci[oa][- ](?:gerente|administrador[a]?|diretor[a]?)'), 'Managing Director', 90],
  [uw('president[ea]'), 'President', 88],
  [uw('titular'), 'Owner', 85],
];
// Only as the whole title ("Director", "Administradora"): "Director comercial" or "Administrador de sistemas" is staff.
const LEADERSHIP_LATIN_ALONE = [
  [/^(directora|diretora)$/i, 'Director', 80],
  [/^(administrador[a]?(?: general)?)$/i, 'Administrator', 78],
];
// "Director" alone is a leader on a Spanish / Portuguese site only (an English "Director" is a staff title).
const LEADERSHIP_LATIN_ALONE_LANG = [[/^(director|diretor)$/i, 'Director', 80]];
const NOT_LEADER_LATIN = uw('vice-?president[ea]|vice|sub-?gerente|sub-?director[a]?|sub-?diretor[a]?|asistente|assistente|secretari[oa]|asesor[a]?|auxiliar|adjunt[oa]|coordinador[a]?|ex-?director[a]?|ex-?gerente|ex-?president[ea]|ex-?propietari[oa]|anterior|comercial|de ventas|de marketing|de operaciones|de sucursal|sucursal|regional|de proyectos|financier[oa]|t[eé]cnic[oa]|de arte|creativ[oa]|m[eé]dic[oa]|acad[eé]mic[oa]|de sistemas|de redes|de contenidos?|de propiedades|de obra|de recursos humanos|rrhh');
// "Oficina principal", "Sucursal principal", "Página principal": the Spanish adjective "main", never a title.
const PRINCIPAL_ADJ = uw('(?:oficina|sucursal|sede|casa|local|p[aá]gina|men[uú]|calle|avenida|entrada|direcci[oó]n|tel[eé]fono|n[uú]mero|contacto|escritorio|sal[oó]n|plato|categor[ií]a|foto|imagen|banner|men[uú]) principal');

/** Site language from the business country (es / pt / en). */
const LATIN_ES = new Set(['AR', 'BO', 'CL', 'CO', 'CR', 'CU', 'DO', 'EC', 'ES', 'GT', 'HN', 'MX', 'NI', 'PA', 'PE', 'PR', 'PY', 'SV', 'UY', 'VE', 'GQ']);
const LATIN_PT = new Set(['BR', 'PT', 'AO', 'MZ']);
export function langOfCountry(country) {
  const c = String(country || 'US').toUpperCase();
  return LATIN_ES.has(c) ? 'es' : LATIN_PT.has(c) ? 'pt' : 'en';
}

/**
 * { label, rank } for a leadership title, else null. opts.register: also accept LLC member/manager roles.
 * opts.lang ('es' / 'pt'): the site is Spanish / Portuguese, so "principal" is the adjective "main", not a title,
 * and a bare "Director" counts as a leader.
 */
export function leadershipTitle(title, opts = {}) {
  const t = String(title || '').replace(/\s+/g, ' ').trim();
  if (!t || t.length > 120) return null;
  if (opts.register && /[,/&]/.test(t)) {
    // "Manager, Member" -> best of the parts.
    const best = t.split(/\s*[,/&]\s*/).map((p) => leadershipTitle(p, opts)).filter(Boolean).sort((a, b) => b.rank - a.rank)[0];
    return best || null;
  }
  if (NOT_LEADER.test(t) || NOT_LEADER_LATIN.test(t)) return null;
  const latin = opts.lang === 'es' || opts.lang === 'pt';
  for (const [re, label, rank] of LEADERSHIP) {
    if (!re.test(t)) continue;
    // "principal" on a Spanish / Portuguese site, or "Oficina principal" anywhere: not a title.
    if (label === 'Principal' && (latin || PRINCIPAL_ADJ.test(t))) continue;
    return { label, rank };
  }
  for (const [re, label, rank] of LEADERSHIP_LATIN) if (re.test(t)) return { label, rank };
  const bare = t.replace(/[.:;,]+$/, '').trim();
  for (const [re, label, rank] of LEADERSHIP_LATIN_ALONE) if (re.test(bare)) return { label, rank };
  if (latin) for (const [re, label, rank] of LEADERSHIP_LATIN_ALONE_LANG) if (re.test(bare)) return { label, rank };
  if (opts.register) for (const [re, label, rank] of REGISTER_ONLY) if (re.test(t)) return { label, rank };
  return null;
}

export function splitFirstLast(name) {
  const p = nameParts(name);
  return { firstName: p.first || null, lastName: p.last || null };
}

/** How many distinct leadership roles a title names ("Managing Partner & Co-Founder" -> 2). Tie-break only. */
export function leadershipRoleCount(title) {
  const t = String(title || '');
  if (NOT_LEADER.test(t) || NOT_LEADER_LATIN.test(t)) return 0;
  return LEADERSHIP.filter(([re]) => re.test(t)).length + LEADERSHIP_LATIN.filter(([re]) => re.test(t)).length;
}

/**
 * Tidy a scraped job title: drop contact details, quoted nicknames and non-job parts after "|"
 * ("CO-CEO & FOUNDER| jon@x.com Mobile/Txt 828-..." -> "Co-CEO & Founder", "PRINCIPAL | FATHER" -> "Principal").
 */
export function tidyTitle(raw) {
  let t = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!t) return t;
  t = t.split(/\S+@\S+|\b(?:mobile|cell|txt|text|phone|tel|call|email|e-mail|direct|office)\b\s*[/:]?|[+(]?\d[\d\s().-]{6,}/i)[0];
  t = t.replace(/[“"”][^“"”]*[“"”]?/g, ' ');
  const parts = t.split(/\s*[|•·]\s*/).filter(Boolean);
  if (parts.length > 1) {
    const lead = parts.filter((p) => leadershipTitle(p));
    t = (lead.length ? lead : parts.slice(0, 1)).join(' & ');
  }
  // "Founder of Central Lending. Mortgage Pool and ..." -> "Founder of Central Lending"
  t = t.split(/\.\s+(?=[A-Z])/)[0];
  // "Founder (Residential Mortgage Loan Originator, NMLS ID#" -> "Founder"; "Our founder" -> "Founder".
  if (leadershipTitle(t.replace(/\s*\(.*$/, ''))) t = t.replace(/\s*\(.*$/, '');
  t = t.replace(/^(our|the)\s+(?=\S)/i, '').replace(/^[a-z]/, (c) => c.toUpperCase());
  t = t.replace(/[\s,;:&/|•·–—-]+$/g, '').replace(/^[\s,;:&/|•·–—-]+/g, '').trim();
  if (t.length > 3 && t === t.toUpperCase()) {
    t = t.toLowerCase().replace(/\b([a-z])/g, (c) => c.toUpperCase()).replace(/\b(Ceo|Cfo|Coo|Cto|Llc|Vp)\b/g, (w) => w.toUpperCase()).replace(/\bCo-Ceo\b/gi, 'Co-CEO');
  }
  return t.slice(0, 80);
}

/**
 * Name forms of a company for register/filing/search lookups, best first:
 * "Matchpoint Lending (MPL Group LLC)" -> ["Matchpoint Lending", "MPL Group LLC"],
 * "Acme Capital dba Acme Lending" -> ["Acme Capital", "Acme Lending"].
 */
export function companyVariants(name) {
  const raw = String(name || '').replace(/\s+/g, ' ').trim();
  if (!raw) return [];
  const out = [];
  const add = (s) => {
    const v = String(s || '').replace(/^[\s,;:|–—-]+|[\s,;:|–—-]+$/g, '').trim();
    if (v.length >= 3 && /[a-z]/i.test(v) && !out.some((o) => o.toLowerCase() === v.toLowerCase())) out.push(v);
  };
  const inParens = [...raw.matchAll(/\(([^()]{3,60})\)/g)].map((m) => m[1].replace(/^(formerly|fka|f\/k\/a|aka|a\/k\/a|dba|d\/b\/a)\s+/i, ''));
  const base = raw.replace(/\s*\([^()]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  for (const part of base.split(/\s+(?:dba|d\/b\/a|d\.b\.a\.|aka|a\/k\/a)\s+|\s+[|]\s+/i)) add(part);
  for (const p of inParens) add(p);
  return out;
}
