// Business emails and the owner's email. Order for the owner: (1) published anywhere we read,
// (2) the company's format learned from another person's real address, (3) pattern guess.
// A guess is always labelled status 'guess' (or catch_all / verified after a real check) — never "found".
import { extractEmails, isGenericEmail } from '../../extract.js';
import { nameParts, normToken, sameFirstName, sameFullName } from '../people/names.js';

const FREEMAIL = /^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|mac|aol|proton|protonmail|gmx|zoho|yandex|mail|comcast|att|sbcglobal|bellsouth|verizon|cox|earthlink)\.[a-z.]+$/i;
export const isFreemail = (email) => FREEMAIL.test(String(email).split('@')[1] || '');

// Form placeholders and template text ("jane.doe@", "yourname@", "jsmith@gmail.com"): never a real address.
const PLACEHOLDER_LOCAL = /^(john[._-]?doe|jane[._-]?doe|your[._-]?name|your[._-]?email|youremailaddress|first[._-]?last|firstname[._-]?lastname|firstname|lastname|name|email|e-?mail|username|user|example|someone|test|sample|x{3,}|abc)$/i;
const PLACEHOLDER_FREEMAIL = /^(j[._-]?smith|john[._-]?smith|jane[._-]?smith|jdoe)$/i;
export function isPlaceholderEmail(email) {
  const [local = '', dom = ''] = String(email || '').toLowerCase().split('@');
  if (PLACEHOLDER_LOCAL.test(local) || /(^|\.)(example|domain|yourdomain|yourcompany|yoursite|company)\.(com|org|net)$/.test(dom)) return true;
  return isFreemail(email) && PLACEHOLDER_FREEMAIL.test(local);
}

const onDomain = (email, domain) => {
  const d = String(email).split('@')[1] || '';
  return Boolean(domain) && (d === domain || d.endsWith('.' + domain));
};

// Local-part patterns, most common first for small US lenders.
export const PATTERNS = [
  ['first', (f) => f],
  ['first.last', (f, l) => l && `${f}.${l}`],
  ['flast', (f, l) => l && `${f[0]}${l}`],
  ['firstlast', (f, l) => l && `${f}${l}`],
  ['first_last', (f, l) => l && `${f}_${l}`],
  ['f.last', (f, l) => l && `${f[0]}.${l}`],
  ['firstl', (f, l) => l && `${f}${l[0]}`],
  ['last', (f, l) => l],
  ['last.first', (f, l) => l && `${l}.${f}`],
];

/** Which pattern produced this local part for this person (null if none). */
export function patternOf(email, name) {
  const local = String(email).split('@')[0].toLowerCase();
  const { first, last } = nameParts(name);
  const f = normToken(first); const l = normToken(last);
  if (!f) return null;
  for (const [id, fn] of PATTERNS) if (fn(f, l) === local) return id;
  return null;
}

export function applyPattern(id, name, domain) {
  const { first, last } = nameParts(name);
  const f = normToken(first); const l = normToken(last);
  const fn = PATTERNS.find(([p]) => p === id)?.[1];
  const local = f && fn ? fn(f, l) : null;
  return local ? `${local}@${domain}` : null;
}

export function guessList(name, domain) {
  return [...new Set(PATTERNS.map(([id]) => applyPattern(id, name, domain)).filter(Boolean))];
}

/**
 * Does this address belong to this person? Full patterns always; first-name-only or last-name-only locals
 * only when nobody else among `people` shares that first/last name. Nickname locals count ("bob@" for Robert).
 */
export function emailBelongsTo(email, person, people = []) {
  const local = normToken(String(email).split('@')[0]);
  const { first, last } = nameParts(person.name);
  const f = normToken(first); const l = normToken(last);
  if (!f || !l || !local) return false;
  const p = patternOf(email, person.name);
  const others = people.filter((o) => !sameFullName(o.name, person.name));
  if (p && p !== 'first' && p !== 'last') return true;
  if (p === 'first' || (!p && sameFirstName(local, first) && local.length >= 3)) return !others.some((o) => sameFirstName(nameParts(o.name).first, first));
  if (p === 'last') return l.length >= 4 && !others.some((o) => normToken(nameParts(o.name).last) === l);
  // Shortened first name ("geoff@" for Geoffrey, "maxi@" for Maximiliano): 4+ letters, published only (never
  // guessed), and nobody else on the team has a first name starting the same way.
  if (/^[a-z]{4,}$/.test(local) && local !== f && f.startsWith(local)) return !others.some((o) => normToken(nameParts(o.name).first).startsWith(local));
  // Nickname + last: "bob.smith" for Robert Smith.
  const m = String(email).split('@')[0].toLowerCase().match(/^([a-z]+)[._-]?([a-z]+)$/);
  if (m && sameFirstName(m[1], first) && m[2] === l) return true;
  // Initials ("mz@" for Michael Zuckerman, "did@" for Darel I. Daik): only when published (never guessed)
  // and nobody else on the team has the same initials.
  const ini = initialsOf(person.name);
  if (local === ini.short || (ini.long && local === ini.long)) {
    return !others.some((o) => { const x = initialsOf(o.name); return x.short === local || x.long === local; });
  }
  return false;
}

/** "Michael Zuckerman" -> { short: 'mz' }, "Darel I. Daik" -> { short: 'dd', long: 'did' }. */
export function initialsOf(name) {
  const { first, last, middle } = nameParts(name);
  const f = normToken(first)[0] || ''; const l = normToken(last)[0] || ''; const m = normToken(middle[0] || '')[0] || '';
  return { short: f && l ? f + l : null, long: f && l && m ? f + m + l : null };
}

// Text extraction sometimes glues an escaped no-break space to the address ("u00a0sales@...").
const ARTIFACT = /^(?:u00a0|u200b|u2002|u2003|x00a0|nbsp)+/i;

/** Emails on the lender's pages: [{ value, page, kind }] (owned domain or freemail; agency/vendor domains dropped). */
export function collectSiteEmails(pages, domain) {
  const out = [];
  for (const page of pages) {
    for (const raw of extractEmails(page.html, page.text)) {
      const e = raw.replace(ARTIFACT, '');
      if (!/^[^@\s]+@/.test(e)) continue;
      if (!onDomain(e, domain) && !isFreemail(e)) continue;
      if (/^(noreply|no-reply|donotreply|wordpress|admin@wordpress|postmaster|abuse)/.test(e) || isPlaceholderEmail(e)) continue;
      if (!out.some((x) => x.value === e)) out.push({ value: e, url: page.url, kind: page.kind });
    }
  }
  return out;
}

/** Learn the company's format from people whose real address we have: returns pattern id or null. */
export function learnFormat(emails, people, domain, exceptName) {
  const votes = new Map();
  for (const e of emails) {
    if (!onDomain(e.value, domain) || isGenericEmail(e.value)) continue;
    for (const p of people) {
      if (exceptName && sameFullName(p.name, exceptName)) continue;
      const id = patternOf(e.value, p.name);
      if (id && emailBelongsTo(e.value, p, people)) votes.set(id, (votes.get(id) || 0) + 1);
    }
  }
  return [...votes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

/**
 * Owner email candidates in priority order. `emails` = [{ value, url, kind }]: the lender's own pages first,
 * then addresses published elsewhere (kind 'web' = a search result page, 'grok' = a page the Grok bot cited).
 * Returns { published: { value, url, kind } | null, format: pattern id | null, candidates: [email] }
 */
export function ownerEmailCandidates({ dm, people, emails, domain }) {
  const rank = (e) => (e.kind === 'web' ? 1 : e.kind === 'grok' ? 2 : 0);
  const published = [...emails].sort((a, b) => rank(a) - rank(b)).find((e) => emailBelongsTo(e.value, dm, people)) || null;
  if (published) return { published, format: null, candidates: [published.value] };
  if (!domain) return { published: null, format: null, candidates: [] };
  const format = learnFormat(emails, people, domain, dm.name);
  const guesses = guessList(dm.name, domain);
  const first = format ? applyPattern(format, dm.name, domain) : null;
  return { published: null, format, candidates: first ? [first, ...guesses.filter((g) => g !== first)] : guesses };
}
