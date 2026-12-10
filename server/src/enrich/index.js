import { crawlSite } from './website.js';
import { findLinkedInPeople, llmExtractPeople } from './people.js';
import { verifyEmails, getMx } from '../verify.js';
import { guessEmails, splitName, isGenericEmail, normalizePhone, rootDomain, NON_OWNED_HOSTS } from '../extract.js';

const FREEMAIL = /^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|mac|aol|proton|protonmail|gmx|zoho|yandex|mail)\.[a-z.]+$/i;

const norm = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, '');

// Does this email belong to this person? ("jane.doe@", "jdoe@", "jane@")
function emailMatchesPerson(email, person) {
  const local = norm(email.split('@')[0]);
  const { first, last } = splitName(person.name);
  const f = norm(first), l = norm(last);
  if (!f) return false;
  return (l && local.includes(l) && (local.includes(f) || local.startsWith(f[0]))) || local === f || (l && local === l) || local === `dr${l}`;
}

// Learn the company's email format from a known person/email pair, then apply it to someone else.
function inferPattern(knownEmail, knownPerson, target, domain) {
  const guesses = guessEmails(knownPerson.name, domain);
  const idx = guesses.indexOf(knownEmail);
  if (idx < 0) return null;
  return guessEmails(target.name, domain)[idx] || null;
}

function pickDecisionMaker(people) {
  // Staff found only via LinkedIn without a leadership title (rank < 40) never count.
  return [...people].filter((p) => p.rank >= 40).sort((a, b) => b.rank - a.rank)[0] || null;
}

/**
 * Turn a discovered place into an enriched lead.
 * opts: { country, city, verify, findLinkedIn }
 */
export async function enrichPlace(place, opts = {}) {
  const lead = {
    business: place.name,
    category: place.category || null,
    address: place.address || null,
    website: place.website || null,
    rating: place.rating ?? null,
    reviews: place.reviews ?? null,
    mapsUrl: place.mapsUrl || null,
    source: place.source,
    lat: place.lat ?? null,
    lng: place.lng ?? null,
    phone: null,
    phones: [],
    whatsapp: [],
    email: null,
    emailStatus: null,
    emails: [],
    decisionMaker: null,
    people: [],
    socials: {},
    notes: [],
  };

  const mainPhone = place.phone ? normalizePhone(place.phone, opts.country) : null;
  if (mainPhone) lead.phones.push({ ...mainPhone, source: 'listing' });
  const country = mainPhone?.country || opts.country;
  if (place.email) lead.emails.push({ email: place.email.toLowerCase(), source: 'listing', type: isGenericEmail(place.email) ? 'generic' : 'personal' });
  if (place.facebook) lead.socials.facebook = place.facebook;
  if (place.instagram) lead.socials.instagram = place.instagram;

  const host = lead.website ? rootDomain(lead.website) : null;
  const ownsDomain = host && !NON_OWNED_HOSTS.test(host);
  let domain = ownsDomain ? host : null;

  // 1. Website crawl
  let site = null;
  const stage = opts.stage || (() => {});
  if (lead.website) {
    stage('crawling website');
    site = await crawlSite(lead.website, { country });
    if (site.error) lead.notes.push(site.error);
    if (site.finalUrl) {
      const finalHost = rootDomain(site.finalUrl);
      if (finalHost && !NON_OWNED_HOSTS.test(finalHost)) domain = finalHost;
    }
    for (const e of site.emails) {
      if (lead.emails.some((x) => x.email === e.email)) continue;
      const ed = e.email.split('@')[1];
      // Emails on someone else's domain (web agency, plugin vendor) rank last.
      const foreign = domain && !FREEMAIL.test(ed) && !(ed.endsWith(domain) || domain.endsWith(ed));
      lead.emails.push({ email: e.email, source: 'website', page: e.page, type: foreign ? 'other' : isGenericEmail(e.email) ? 'generic' : 'personal' });
    }
    for (const p of site.phones) if (!lead.phones.some((x) => x.e164 === p.e164)) lead.phones.push({ ...p, source: 'website' });
    lead.whatsapp = site.whatsapp;
    lead.socials = { ...site.socials, ...lead.socials };
    lead.people = site.people.map(({ name, title, role, rank, source, page }) => ({ name, title, role, rank, source, page }));
  }

  // 2. Optional LLM pass when heuristics found nobody
  if (site && !lead.people.some((p) => p.rank >= 55) && site.texts.length) {
    stage('AI extraction');
    for (const p of await llmExtractPeople(lead.business, site.texts)) {
      if (!lead.people.some((x) => x.name.toLowerCase() === p.name.toLowerCase())) lead.people.push(p);
    }
  }

  // 3a. LinkedIn profile links found on the website: attach to people by name.
  for (const url of lead.socials.linkedinPeople || []) {
    const slug = norm(url.split('/in/')[1] || '');
    const person = lead.people.find((p) => { const { first, last } = splitName(p.name); return last && slug.includes(norm(last)) && slug.includes(norm(first)); });
    if (person && !person.linkedin) { person.linkedin = url; person.linkedinConfidence = 'high'; person.linkedinSource = 'website'; }
  }

  // 3b. LinkedIn search (free ddgs helper, or Serper/Brave/SearXNG when configured).
  // Skipped when the decision maker's profile is already linked on the website.
  const topPerson = pickDecisionMaker(lead.people.filter((p) => p.rank >= 50));
  if (opts.findLinkedIn && !topPerson?.linkedin) {
    stage('LinkedIn search');
    const found = await findLinkedInPeople({
      businessName: lead.business,
      aliases: [...(site?.companyNames || []), place.name],
      domain,
      city: opts.city,
      knownPeople: lead.people,
      decisionMaker: topPerson ? topPerson.name.replace(/^(dr|mr|mrs|ms)\.?\s+/i, '') : null,
    });
    for (const m of found) {
      const existing = lead.people.find((x) => (m.matchedPerson && x.name === m.matchedPerson) || x.name.toLowerCase() === m.name.toLowerCase());
      if (existing) {
        if (!existing.linkedin) Object.assign(existing, { linkedin: m.linkedin, linkedinConfidence: m.confidence, linkedinSource: 'search' });
      } else {
        lead.people.push({ name: m.name, title: m.title, role: m.role, rank: m.rank, source: m.source, linkedin: m.linkedin, linkedinConfidence: m.confidence, linkedinSource: 'search' });
      }
    }
  }

  // 4. Emails for people
  const domainEmails = lead.emails.filter((e) => domain && e.email.endsWith('@' + domain));
  for (const person of lead.people) {
    const own = lead.emails.find((e) => e.type !== 'generic' && emailMatchesPerson(e.email, person));
    if (own) { person.email = own.email; person.emailSource = 'website'; }
  }
  const dm = pickDecisionMaker(lead.people);
  if (dm && !dm.email && domain) {
    // Use the company's known format if another person's email is on the site.
    let inferred = null;
    for (const p of lead.people) {
      if (p !== dm && p.email && p.email.endsWith('@' + domain)) { inferred = inferPattern(p.email, p, dm, domain); if (inferred) break; }
    }
    const candidates = inferred ? [inferred, ...guessEmails(dm.name, domain).filter((e) => e !== inferred)] : guessEmails(dm.name, domain);
    stage('verifying emails');
    if (opts.verify && candidates.length && (await getMx(domain)).length) {
      const known = domainEmails.map((e) => e.email).filter((e) => !candidates.includes(e));
      const statuses = await verifyEmails(domain, [...candidates, ...known]);
      for (const e of domainEmails) if (statuses[e.email]) e.status = statuses[e.email];
      const valid = candidates.find((e) => statuses[e] === 'valid');
      if (valid) { dm.email = valid; dm.emailStatus = 'verified'; dm.emailSource = 'pattern+smtp'; }
      else if (Object.values(statuses).some((s) => s === 'catch-all')) { dm.email = candidates[0]; dm.emailStatus = 'catch-all'; dm.emailSource = inferred ? 'company-pattern' : 'pattern-guess'; }
      else if (candidates.every((e) => statuses[e] === 'invalid')) lead.notes.push(`no mailbox found for ${dm.name} at ${domain}`);
      else { dm.email = candidates[0]; dm.emailStatus = 'unverified'; dm.emailSource = inferred ? 'company-pattern' : 'pattern-guess'; }
    } else if (candidates.length) {
      dm.email = candidates[0]; dm.emailStatus = 'unverified'; dm.emailSource = inferred ? 'company-pattern' : 'pattern-guess';
    }
  } else if (dm?.email) {
    dm.emailStatus = 'found';
  }
  // Verify website emails on the business domain if not already done above.
  if (opts.verify && domain && domainEmails.length && !domainEmails.some((e) => e.status)) {
    const statuses = await verifyEmails(domain, domainEmails.map((e) => e.email));
    for (const e of domainEmails) e.status = statuses[e.email];
  }
  if (dm) lead.decisionMaker = { name: dm.name, title: dm.title, role: dm.role, email: dm.email || null, emailStatus: dm.emailStatus || null, emailSource: dm.emailSource || null, linkedin: dm.linkedin || null, linkedinConfidence: dm.linkedinConfidence || null, source: dm.source };

  // 5. Best contact fields
  // Preference: confirmed decision-maker email > personal site email > catch-all DM guess > generic > unverified guess.
  const usable = lead.emails.filter((e) => e.status !== 'invalid' && e.status !== 'no-mx')
    .sort((a, b) => (a.type === 'other') - (b.type === 'other'));
  const onDomain = (e) => domain && e.email.endsWith('@' + domain);
  const dmEmail = lead.decisionMaker?.email ? { email: lead.decisionMaker.email, status: lead.decisionMaker.emailStatus, type: 'personal' } : null;
  const best = (['verified', 'found'].includes(dmEmail?.status) && dmEmail)
    || usable.find((e) => e.type === 'personal' && onDomain(e))
    || usable.find((e) => e.type === 'personal')
    || (dmEmail?.status === 'catch-all' && dmEmail)
    || usable.find((e) => onDomain(e))
    || usable[0]
    || dmEmail;
  if (best) {
    lead.email = best.email;
    lead.emailStatus = best.status === 'valid' ? 'verified' : best.status && best.status !== 'unknown' ? best.status : best.type === 'generic' ? 'generic' : 'found';
    lead.emailType = best.type || 'personal';
  }
  const mobile = lead.phones.find((p) => p.type === 'MOBILE');
  lead.phone = lead.phones[0]?.display || null;
  lead.mobile = mobile?.display || (lead.whatsapp[0] ? normalizePhone(lead.whatsapp[0])?.display : null) || null;
  lead.linkedin = lead.decisionMaker?.linkedin || lead.socials.linkedinCompany || null;
  lead.domain = domain;

  // Strip internal ranking fields before saving.
  lead.people = lead.people.map(({ rank, ...p }) => p);
  return lead;
}

export function leadScore(lead) {
  let s = 0;
  if (lead.email) s += 30;
  if (lead.decisionMaker) s += 20;
  if (lead.decisionMaker?.email) s += 20;
  if (lead.decisionMaker?.emailStatus === 'verified' || lead.decisionMaker?.emailStatus === 'found') s += 10;
  if (lead.phone) s += 10;
  if (lead.mobile) s += 5;
  if (lead.linkedin) s += 5;
  return s;
}
