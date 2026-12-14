// Explicit statements on the lender's own pages that tie a person to a leadership role AT THIS COMPANY:
//   "By Jason Milliken, CEO of HML Solutions."      "Acme Lending founder Jane Doe"
//   "Jane Doe is the President of Acme Lending"      "Jane Doe founded Acme Lending in 2009"
//   "our founder, Jane Doe" (own pages only: home / about / contact, never blog posts)
// The company in the sentence must match the lender (name, legal name or domain), so testimonials
// ("John Smith, CEO of Smith Builders") never count. Exported for tests.
import { companyMatch, domainLabelOf } from '../../enrich/linkedin.js';
import { cleanPersonName, isPersonName, leadershipTitle } from './names.js';

// Case-insensitive pieces inside an otherwise case-sensitive regex (names must be capitalised).
const ci = (s) => s.replace(/[a-z]/g, (c) => `[${c.toUpperCase()}${c}]`);
const ROLE = ['co-founder', 'cofounder', 'founder', 'co-owner', 'owner', 'ceo', 'chief executive officer', 'president',
  'managing member', 'managing partner', 'managing principal', 'founding partner', 'principal'].map(ci).join('|');
const TITLE = `(?:${ROLE})(?:[ ]*(?:&|and|/|,)[ ]*(?:${ROLE}))?`;
// Words of a name sit on one line (menus put one item per line: "Owner\nPortal Login" is no name).
const NAME = "[A-Z][a-z'’-]+(?: [A-Z]\\.?| [A-Z][a-z'’-]+)? (?:Mc|Mac|De|Di|O')?[A-Z][a-zA-Z'’-]+";
// Capitalised words that are never part of a person's name ("Owner Portal Login", "President Club Award").
const NOT_NAME_WORD = /^(portal|login|log|sign|club|award|awards|story|stories|video|videos|message|corner|blog|team|page|programs?|loans?|lending|lender|capital|funding|office|news|updates?|letter|series|spotlight|interview|podcast|profile|bio|desk|notes?|welcome|investors?|relations|services|solutions|real|estate|property|properties|homes?|group|fund|apply|now|today|here|more|read|learn|contact|us|about|our|the|corporate|leadership|board|circle|occupied|financing|financial|mortgage|private|hard|money|bridge|rental|commercial|residential|fix|flip|insights|forum|academy|network|summit|events?|day|week|month|year|quotes?)$/i;
const COMPANY = "[A-Z0-9&][^,.;:!?()\\n]{2,60}";
const THE = `(?:${ci('the')}\\s+|${ci('our')}\\s+)?`;

const PATTERNS = [
  // "Jason Milliken, CEO of HML Solutions" / "Jane Doe, the Founder & CEO at Acme"
  { re: new RegExp(`(${NAME}),\\s+${THE}(${TITLE})\\s+(?:${ci('of')}|${ci('at')})\\s+(${COMPANY})`, 'g'), name: 1, title: 2, company: 3 },
  // "Jane Doe is the President of Acme Lending" / "Jane Doe serves as CEO of Acme"
  { re: new RegExp(`(${NAME})\\s+(?:${ci('is')}|${ci('serves as')}|${ci('is also')})\\s+${THE}(?:${ci('a')}\\s+)?(${TITLE})\\s+(?:${ci('of')}|${ci('at')})\\s+(${COMPANY})`, 'g'), name: 1, title: 2, company: 3, side: 'head' },
  // "Acme Lending founder Jane Doe" / "Acme Lending's CEO, Jane Doe"
  { re: new RegExp(`(${COMPANY}?)(?:'s|’s)?\\s+(${TITLE}),?\\s+(${NAME})`, 'g'), name: 3, title: 2, company: 1, side: 'tail' },
  // "Jane Doe founded Acme Lending" / "co-founded"
  { re: new RegExp(`(${NAME})\\s+(?:${ci('co-founded')}|${ci('founded')}|${ci('started')}|${ci('launched')})\\s+(${COMPANY})`, 'g'), name: 1, title: null, company: 2, fixedTitle: 'Founder', side: 'head' },
];
// Spanish / Portuguese statements on Latin American business sites:
//   "Juan Pérez, fundador de Habitare"   "Habitare fue fundada en 2009 por Juan Pérez"   "nuestro fundador, Juan Pérez"
const ROLE_ES = ['co-fundador', 'co-fundadora', 'cofundador', 'cofundadora', 'fundador', 'fundadora', 'propietario', 'propietaria',
  'dueño', 'dueña', 'presidente', 'presidenta', 'director general', 'directora general', 'gerente general', 'socio fundador',
  'socia fundadora', 'sócio-fundador', 'proprietário', 'diretor geral'].map(ci).join('|');
const TITLE_ES = `(?:${ROLE_ES})(?:[ ]*(?:&|y|e|/|,)[ ]*(?:${ROLE_ES}))?`;
const NAME_ES = "[A-ZÁÉÍÓÚÑ][a-záéíóúñü'’-]+(?: [A-Z]\\.?| [A-ZÁÉÍÓÚÑ][a-záéíóúñü'’-]+)? (?:(?:de|del|de la) )?[A-ZÁÉÍÓÚÑ][a-zA-Záéíóúñü'’-]+";
const COMPANY_ES = "[A-Z0-9&ÁÉÍÓÚÑ][^,.;:!?()\\n]{2,60}";
PATTERNS.push(
  { re: new RegExp(`(${NAME_ES}),\\s+(?:${ci('nuestro')}\\s+|${ci('nuestra')}\\s+|${ci('el')}\\s+|${ci('la')}\\s+)?(${TITLE_ES})\\s+(?:${ci('de')}|${ci('del')}|${ci('en')}|${ci('da')}|${ci('do')})\\s+(${COMPANY_ES})`, 'g'), name: 1, title: 2, company: 3 },
  { re: new RegExp(`(${COMPANY_ES}?)\\s+(?:${ci('fue')}\\s+|${ci('foi')}\\s+)?(?:${ci('fundada')}|${ci('fundado')}|${ci('creada')}|${ci('creado')})\\s+(?:${ci('en')}\\s+(?:${ci('el')}\\s+${ci('año')}\\s+)?\\d{4}\\s+)?${ci('por')}\\s+(${NAME_ES})`, 'g'), name: 2, title: null, company: 1, fixedTitle: 'Fundador', side: 'tail' },
);
// "our founder, Jane Doe" / "Our President, J. Glenn Lee": the page's own company by definition.
const OUR = new RegExp(`\\b${ci('our')}\\s+(${TITLE}),?\\s+(${NAME})`, 'g');
const OUR_ES = new RegExp(`(?:${ci('nuestro')}|${ci('nuestra')}|${ci('nosso')}|${ci('nossa')})\\s+(${TITLE_ES}),?\\s+(${NAME_ES})`, 'g');
const words = (s) => String(s || '').toLowerCase().replace(/&/g, ' and ').match(/[a-z0-9]+/g) || [];
const SUFFIX_WORD = /^(llc|inc|corp|co|company|ltd|lp|group)$/;

/**
 * Is the lender's name at the start ('head') or the end ('tail') of a captured phrase?
 * "Acme Lending, a client of ..." -> head ok; "Smith Builders and Acme Lending" -> head not ok.
 */
export function companyAtEdge(phrase, side, aliases, label) {
  const w = words(phrase).filter((x, i, a) => !(side === 'head' && i === 0 && x === 'the' && a.length > 1));
  if (!w.length) return false;
  const known = new Set(aliases.flatMap(words));
  const edge = side === 'head' ? w[0] : w[w.length - 1];
  if (!known.has(edge) && !(SUFFIX_WORD.test(edge) && side === 'tail') && !(label && label.startsWith(edge) && edge.length >= 3)) return false;
  for (let n = 1; n <= Math.min(w.length, 7); n++) {
    const part = side === 'head' ? w.slice(0, n) : w.slice(-n);
    if (companyMatch(part.join(' '), aliases, label) >= 0.9) return true;
  }
  return false;
}

const LEAD_WORD = /^(by|with|meet|from|and|contact|call|email|ask|dear|hi|hello|thanks|thank|welcome|about|says|said|written|posted|author|founder|ceo|owner|president|principal|our|the|mr|mrs|ms|dr)\.?$/i;
const FORMER = /\b(former(ly)?|ex-|previous(ly)?|retired|late|passed away|in memory|memoriam)\b/i;

/**
 * Leadership statements in one page text.
 * ctx: { aliases: [company names], domain, own: true when the text is the lender's own page }
 * Returns [{ name, title, quote }]
 */
export function findStatements(text, ctx = {}) {
  const t = String(text || '').replace(/[ \t\r\f\v]+/g, ' ');
  const label = domainLabelOf(ctx.domain);
  const aliases = (ctx.aliases || []).filter(Boolean);
  const out = [];
  const add = (rawName, rawTitle, quote, at) => {
    // The name pattern also swallows a capitalised word before the name ("By Jason Milliken", "Meet Jane Doe").
    const nw = String(rawName || '').trim().split(/\s+/);
    while (nw.length > 2 && LEAD_WORD.test(nw[0])) nw.shift();
    const name = cleanPersonName(nw.join(' '));
    if (!isPersonName(name) || name.split(' ').some((w) => NOT_NAME_WORD.test(w.replace(/[.'’]/g, '')))) return;
    const title = String(rawTitle || '').replace(/\s+/g, ' ').replace(/[,\s]+$/, '').trim();
    if (!leadershipTitle(title)) return;
    if (FORMER.test(t.slice(Math.max(0, at - 30), at + quote.length))) return;
    const prev = out.find((o) => o.name === name);
    if (prev) { if ((leadershipTitle(title)?.rank || 0) > (leadershipTitle(prev.title)?.rank || 0)) prev.title = title; return; }
    out.push({ name, title: title.replace(/(^|[\s/&-])([a-záéíóúñ])/g, (m0, p1, c) => p1 + c.toUpperCase()).replace(/\bCeo\b/g, 'CEO'), quote: quote.replace(/\s+/g, ' ').trim().slice(0, 200) });
  };
  for (const p of PATTERNS) {
    for (const m of t.matchAll(p.re)) {
      // The company phrase must be this lender (a distinctive word of its name, or the domain).
      const company = String(m[p.company] || '').trim();
      if (!company || !companyAtEdge(company, p.side, aliases, label)) continue;
      add(m[p.name], p.fixedTitle || m[p.title], m[0], m.index);
    }
  }
  if (ctx.own) for (const m of t.matchAll(OUR)) add(m[2], m[1], m[0], m.index);
  if (ctx.own) for (const m of t.matchAll(OUR_ES)) add(m[2], m[1], m[0], m.index);
  return out;
}
