// Business leads (the "Find businesses" searches) researched by the SAME engine, data points and rules as lender
// leads (src/lender/people + src/lender/contacts):
//   - owner = a person with a leadership title; "confirmed" only when 2 independent sources name them; Claude checks
//     unclear team pages; nobody titled = a "Main contact" only when a directory and the site agree; else blank
//   - owner email only when PUBLISHED on a page we can link to, or a mailbox the mail server CONFIRMED (verified,
//     not catch-all). Never a pattern guess, not stored, not shown.
//   - every layer tried is in the research trail (record.trace) for "How we found each data point"
// Lender-only parts (lender type, loan activity, grade, DataForSEO, Grok, ads/traffic signals) do not run.
// US-only sources (state registers, SEC, NMLS, AAPL, BiggerPockets) are skipped outside the US.
//
//   searchLeadToRecord(lead, { country, city })  -> lender-shaped record (newLender, kind 'business')
//   runBusinessEngine(lead, opts)                -> { record, lead } (lead = search-lead shape + lead.engine)
//   recordToSearchLead(base, record)             -> search-lead shape the UI / CSV / imports read
//   mergeReenriched(oldLead, newLead)            -> re-enrich merge: keeps real facts, drops guesses and old owners
import { newLender, rootDomainOf } from '../lender/schema.js';
import { trace, TOOLS } from '../lender/trace.js';
import { leadershipTitle, langOfCountry, sameFullName } from '../lender/people/names.js';
import { normalizePhone, isGenericEmail, NON_OWNED_HOSTS, rootDomain } from '../extract.js';

export const ENGINE_VERSION = 1;
const PUBLISHED = /^(published|grok_published)/;
const FREEMAIL = /^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|mac|aol|proton|protonmail|gmx|zoho|yandex|mail)\.[a-z.]+$/i;
// Old search-lead owner emails that were pattern guesses (enrich/index.js before the engine).
const GUESS_SOURCE = /pattern|guess|company-pattern|format/i;

const listingSource = (lead) => (lead?.source === 'openstreetmap' ? 'openstreetmap' : lead?.source === 'google_places_api' ? 'google_places_api' : 'google_maps');
const LISTING_LABEL = { google_maps: 'Google Maps listing', openstreetmap: 'OpenStreetMap listing', google_places_api: 'Google Places listing' };

/** The business's own website, or null when the listing points to a social page / site builder / directory. */
function ownWebsite(url) {
  if (!url) return null;
  const host = rootDomain(url);
  if (!host || NON_OWNED_HOSTS.test(host)) return null;
  return /^https?:\/\//i.test(url) ? url : `https://${url}`;
}

/** Country of the lead: the job's, else the listing phone's, else US. */
function leadCountry(lead, opts = {}) {
  const c = opts.country || lead?.country || lead?.engine?.country;
  if (c) return String(c).toUpperCase();
  const e = (lead?.phones || []).find((p) => p?.e164)?.e164;
  return (e && normalizePhone(e)?.country) || 'US';
}

/**
 * A saved search lead (or a fresh one built from a map listing) -> lender-shaped record for the engine.
 * opts: { country (ISO2), city }
 */
export function searchLeadToRecord(lead, opts = {}) {
  const country = leadCountry(lead, opts);
  const src = listingSource(lead);
  const website = ownWebsite(lead.website);
  const rec = newLender({
    kind: 'business',
    country,
    lang: langOfCountry(country),
    company: lead.business || null,
    website,
    hq: { city: opts.city || null, state: null, address: lead.address || null, country, source: src, url: lead.mapsUrl || null },
    discoveredFrom: [{ source: src, url: lead.mapsUrl || null, detail: [lead.category, lead.address].filter(Boolean).join(' - ') || null }],
    rating: lead.rating ?? null,
    reviews: lead.reviews ?? null,
  });
  if (!website) { rec.domain = null; }
  // The listing's phone: a Google Maps listing is the business's Google profile (the contacts stage reads it there);
  // other listings go straight into the business phones.
  const listingPhone = (lead.phones || []).find((p) => p.source === 'listing') || (lead.phone ? normalizePhone(lead.phone, country) : null);
  const e164 = listingPhone?.e164 || null;
  if (e164) {
    const value = listingPhone.display || normalizePhone(e164)?.display || e164;
    if (src === 'google_maps' || src === 'google_places_api') {
      rec.signals.gbp = { phone: e164, url: lead.mapsUrl || null, rating: lead.rating ?? null, reviews: lead.reviews ?? null, name: lead.business || null, address: lead.address || null };
    } else {
      rec.contacts.business.phones.push({ value, e164, type: 'unknown', source: src, url: lead.mapsUrl || null });
    }
  }
  const listingEmail = (lead.emails || []).find((e) => e.source === 'listing');
  if (listingEmail?.email) rec.contacts.business.emails.push({ value: listingEmail.email, source: src, url: lead.mapsUrl || null, status: 'unknown', generic: isGenericEmail(listingEmail.email) });
  if (lead.socials?.facebook) rec.socials.facebook = lead.socials.facebook;
  if (lead.socials?.instagram) rec.socials.instagram = lead.socials.instagram;
  // A listing "website" that is a Facebook / Instagram page is a social profile, not the business site.
  if (lead.website && !website) {
    const host = rootDomain(lead.website) || '';
    if (/facebook\.com$/.test(host) && !rec.socials.facebook) rec.socials.facebook = lead.website;
    if (/instagram\.com$/.test(host) && !rec.socials.instagram) rec.socials.instagram = lead.website;
  }
  // Discovery part of the research trail (website + location come from the listing).
  const T = (field, layer, result, detail, url) => trace(rec, { stage: 'discover', field, layer, tool: src === 'openstreetmap' ? TOOLS.fetch : TOOLS.browser, result, detail, url });
  T('website', LISTING_LABEL[src], website ? 'found' : 'none', website ? website : lead.website ? `listing links ${lead.website} (not the business's own site)` : 'listing has no website', lead.mapsUrl || null);
  T('hq', LISTING_LABEL[src], lead.address ? 'found' : 'none', lead.address || 'listing has no address', lead.mapsUrl || null);
  return rec;
}

/** The owner email if it is REAL (published with a page, or a confirmed mailbox), else null. */
export function realOwnerEmail(e) {
  if (!e?.value || e.status === 'invalid' || e.status === 'guess') return null;
  if (PUBLISHED.test(e.source || '') && e.url) return e;
  if (e.status === 'verified') return e;
  return null;
}

const STATUS_WORD = { verified: 'verified', catch_all: 'catch-all', invalid: 'invalid', unknown: null };
const typeOf = (email, domain) => {
  const d = String(email).split('@')[1] || '';
  if (isGenericEmail(email)) return 'generic';
  if (domain && !FREEMAIL.test(d) && !(d === domain || d.endsWith('.' + domain))) return 'other';
  return 'personal';
};
const phoneEntry = (p, source, url) => {
  const n = normalizePhone(p.e164 || p.value);
  if (!n) return null;
  return { e164: n.e164, display: n.display, type: p.type === 'mobile' ? 'MOBILE' : n.type, country: n.country, source, ...(url ? { url } : {}) };
};

/**
 * Engine record -> the search-lead shape (business, phone, phones, whatsapp, email, emailStatus, emailType, emails,
 * decisionMaker, people, socials, linkedin, domain, mobile) + lead.engine (the full record for "How we found it").
 * base = the listing lead (business, address, rating, mapsUrl, listing phone ...).
 */
export function recordToSearchLead(base, rec) {
  const lead = {
    business: base.business,
    category: base.category ?? null,
    address: base.address ?? null,
    website: base.website ?? null,
    rating: base.rating ?? null,
    reviews: base.reviews ?? null,
    mapsUrl: base.mapsUrl ?? null,
    source: base.source,
    lat: base.lat ?? null,
    lng: base.lng ?? null,
    ...(base.placeId ? { placeId: base.placeId } : {}),
    country: rec.country,
  };
  const domain = rec.domain || null;
  const c = rec.contacts || {};
  // Phones: the listing's first, then the website's (and directories').
  const phones = [];
  const addPhone = (p) => { if (p && !phones.some((x) => x.e164 === p.e164)) phones.push(p); };
  for (const p of base.phones || []) if (p?.source === 'listing') addPhone(phoneEntry(p, 'listing'));
  for (const p of c.business?.phones || []) addPhone(phoneEntry(p, p.source === 'google_profile' || p.source === 'google_maps' || p.source === 'openstreetmap' ? 'listing' : p.source || 'website', p.url));
  lead.phones = phones;
  lead.phone = phones[0]?.display || null;
  // WhatsApp numbers (business + the owner's own), as E.164 strings like before.
  const wa = [...(c.business?.whatsapp || []), ...(c.owner?.whatsapp ? [c.owner.whatsapp] : [])].map((w) => (typeof w === 'string' ? w : w?.e164)).filter(Boolean);
  lead.whatsapp = [...new Set(wa)];
  lead.whatsappDetails = [...(c.business?.whatsapp || []), ...(c.owner?.whatsapp ? [{ ...c.owner.whatsapp, owner: true }] : [])]
    .filter((w) => w && typeof w === 'object' && w.e164).map((w) => ({ e164: w.e164, value: w.value || w.e164, url: w.url || null, owner: Boolean(w.owner) }));
  const mobile = phones.find((p) => p.type === 'MOBILE');
  lead.mobile = mobile?.display || (lead.whatsapp[0] ? normalizePhone(lead.whatsapp[0])?.display || null : null);

  // Owner (decision maker) and their contacts.
  const dm = rec.decisionMaker;
  const lang = langOfCountry(rec.country);
  const ownerEmail = realOwnerEmail(c.owner?.email);
  const ownerPhone = c.owner?.phone || null;
  const li = rec.linkedin?.owner || null;
  lead.decisionMaker = dm ? {
    name: dm.name,
    title: dm.title || null,
    role: dm.role || leadershipTitle(dm.title, { lang })?.label || null,
    confirmed: Boolean(dm.confirmed),
    basis: dm.basis ? String(dm.basis).replace(/\blenders\b/gi, 'businesses').replace(/\blender\b/gi, 'business') : null,
    source: dm.sources?.[0]?.source || null,
    sources: (dm.sources || []).map((s) => ({ source: s.source, url: s.url || null, detail: s.detail || null })),
    email: ownerEmail?.value || null,
    emailStatus: ownerEmail ? (ownerEmail.status === 'verified' ? 'verified' : PUBLISHED.test(ownerEmail.source || '') && ownerEmail.source !== 'published' ? 'web' : 'found') : null,
    emailSource: ownerEmail?.source || null,
    emailUrl: ownerEmail?.url || null,
    phone: ownerPhone ? (normalizePhone(ownerPhone.e164 || ownerPhone.value)?.display || ownerPhone.value) : null,
    phoneConfidence: ownerPhone?.confidence || null,
    phoneSource: ownerPhone?.source || null,
    phoneUrl: ownerPhone?.url || null,
    whatsapp: c.owner?.whatsapp?.e164 || null,
    linkedin: li?.url || null,
    linkedinConfidence: li?.url ? (li.confidence === 'confirmed' ? 'confirmed' : 'likely') : null,
  } : null;
  lead.people = (rec.people || []).map((p) => ({
    name: p.name, title: p.title || null, role: leadershipTitle(p.title, { lang })?.label || null,
    source: p.sources?.[0]?.source || null, page: p.sources?.[0]?.url || null,
    sources: (p.sources || []).map((s) => ({ source: s.source, url: s.url || null, detail: s.detail || null })),
  }));

  // Emails: the owner's (real only), then the business addresses (never invalid or guessed ones).
  const emails = [];
  if (ownerEmail) emails.push({ email: ownerEmail.value, source: ownerEmail.source, page: ownerEmail.url || null, type: 'personal', status: ownerEmail.status === 'verified' ? 'verified' : ownerEmail.status || null, owner: true });
  for (const e of c.business?.emails || []) {
    if (!e?.value || ['invalid', 'guess'].includes(e.status) || emails.some((x) => x.email === e.value)) continue;
    emails.push({ email: e.value, source: e.source === 'search' ? 'web' : e.source || 'website', page: e.url || null, type: typeOf(e.value, domain), status: e.status && e.status !== 'unknown' ? e.status : null });
  }
  lead.emails = emails;
  const onDomain = (e) => domain && (e.email.endsWith('@' + domain) || e.email.split('@')[1]?.endsWith('.' + domain));
  const best = emails.find((e) => e.owner)
    || emails.find((e) => e.type === 'personal' && onDomain(e))
    || emails.find((e) => e.type === 'generic' && onDomain(e))
    || emails.find((e) => e.type !== 'other')
    || emails[0] || null;
  if (best) {
    lead.email = best.email;
    lead.emailType = best.type;
    lead.emailStatus = best.owner ? lead.decisionMaker.emailStatus
      : best.status === 'verified' ? 'verified' : best.status === 'catch_all' ? 'catch-all' : best.type === 'generic' ? 'generic' : 'found';
  } else { lead.email = null; lead.emailType = null; lead.emailStatus = null; }

  // Socials (old key names kept: twitter, linkedinCompany).
  const s = rec.socials || {};
  lead.socials = {
    ...(base.socials || {}),
    ...(s.facebook ? { facebook: s.facebook } : {}),
    ...(s.instagram ? { instagram: s.instagram } : {}),
    ...(s.x ? { twitter: s.x } : {}),
    ...(s.youtube ? { youtube: s.youtube } : {}),
    ...(s.tiktok ? { tiktok: s.tiktok } : {}),
    ...(rec.linkedin?.company?.url ? { linkedinCompany: rec.linkedin.company.url } : {}),
    linkedinPeople: [],
  };
  lead.linkedin = lead.decisionMaker?.linkedin || lead.socials.linkedinCompany || null;
  lead.domain = domain;
  lead.notes = (base.notes || []).filter((n) => !/pattern|guess|no mailbox found/i.test(String(n)));
  lead.score = leadScore(lead);
  lead.engine = engineSnapshot(rec);
  return lead;
}

/** What is kept of the engine record on the lead (everything "How we found each data point" needs). */
export function engineSnapshot(rec) {
  return {
    version: ENGINE_VERSION, kind: 'business', ranAt: new Date().toISOString(),
    id: rec.id, company: rec.company, country: rec.country, lang: rec.lang, website: rec.website, domain: rec.domain,
    hq: rec.hq, discoveredFrom: rec.discoveredFrom,
    people: rec.people || [], decisionMaker: rec.decisionMaker || null,
    contacts: {
      business: rec.contacts?.business || { emails: [], phones: [], whatsapp: [] },
      // The owner email is kept only when real (never a pattern guess).
      owner: { ...(rec.contacts?.owner || {}), email: realOwnerEmail(rec.contacts?.owner?.email) },
    },
    linkedin: rec.linkedin, socials: rec.socials, signals: { gbp: rec.signals?.gbp || null, site: { reachable: rec.signals?.site?.reachable ?? null } },
    research: rec.research || null, stages: rec.stages, notes: rec.notes || [], trace: rec.trace || [],
  };
}

/** Lead quality score (sorting on the search page). Owner confirmed and real owner email weigh most. */
export function leadScore(lead) {
  let s = 0;
  if (lead.email) s += 25;
  if (lead.decisionMaker) s += lead.decisionMaker.role === 'main contact' ? 10 : 20;
  if (lead.decisionMaker?.confirmed) s += 10;
  if (lead.decisionMaker?.email) s += 20;
  if (lead.decisionMaker?.emailStatus === 'verified') s += 5;
  if (lead.phone) s += 10;
  if (lead.mobile || lead.whatsapp?.length) s += 5;
  if (lead.decisionMaker?.linkedin) s += 5;
  return s;
}

/**
 * Run the engine on one lead. opts: { country, city, search, fetch, offline, render, renderPage, mv, smtp, llm,
 * skip, spend (object collecting paid-API use) }. Returns { record, lead }.
 */
export async function runBusinessEngine(lead, opts = {}) {
  const rec = searchLeadToRecord(lead, opts);
  const { findDecisionMaker } = await import('../lender/people/index.js');
  const { findContacts } = await import('../lender/contacts/index.js');
  const { loadLenderSite } = await import('../lender/people/site.js');
  const { withRunSpend } = await import('../paid/index.js');
  const engineOpts = {};
  for (const k of ['search', 'fetch', 'offline', 'render', 'renderPage', 'mv', 'smtp', 'skip', 'verifyBusiness']) if (opts[k] !== undefined) engineOpts[k] = opts[k];
  // LENDER_LLM=false turns every Claude call off, like lender runs.
  if (opts.llm !== undefined) engineOpts.llm = opts.llm;
  else if (process.env.LENDER_LLM === 'false') engineOpts.llm = false;
  const holder = { target: opts.spend || null };
  await withRunSpend(holder, async () => {
    // One crawl of the site, shared by the owner and contact stages.
    const site = rec.website
      ? await loadLenderSite(rec, engineOpts).catch((e) => ({ error: e.message, home: null, all: [], team: [], contact: [] }))
      : { error: 'no website', home: null, all: [], team: [], contact: [] };
    rec.signals.site.reachable = rec.website ? Boolean(site.home) : null;
    // A redirect to another domain (site moved): the domain the site really serves from.
    if (site.home?.url) { const d = rootDomainOf(site.home.url); if (d && !NON_OWNED_HOSTS.test(d)) rec.domain = d; }
    await findDecisionMaker(rec, { ...engineOpts, site });
    await findContacts(rec, { ...engineOpts, site });
  });
  return { record: rec, lead: recordToSearchLead(lead, rec) };
}

/**
 * Re-enrich merge: the new engine result, plus the REAL facts the old lead had that the new run did not see again
 * (listing phone, phones and addresses published on the website, WhatsApp, socials). Dropped: old owners and
 * people (the engine decides again), old owner emails that were pattern guesses (or any unpublished owner email),
 * invalid addresses. Returns the merged lead.
 */
export function mergeReenriched(oldLead = {}, fresh = {}) {
  const out = { ...fresh };
  // Listing facts the old lead had (the base already carries them; fill gaps only).
  for (const k of ['business', 'category', 'address', 'website', 'rating', 'reviews', 'mapsUrl', 'source', 'lat', 'lng', 'placeId']) {
    if ((out[k] == null || out[k] === '') && oldLead[k] != null) out[k] = oldLead[k];
  }
  // Phones: keep every old phone (listing / website numbers were read from a page), new ones first.
  const phones = [...(out.phones || [])];
  for (const p of oldLead.phones || []) if (p?.e164 && !phones.some((x) => x.e164 === p.e164)) phones.push(p);
  out.phones = phones;
  out.phone = out.phone || phones[0]?.display || null;
  out.whatsapp = [...new Set([...(out.whatsapp || []), ...(oldLead.whatsapp || []).filter((w) => typeof w === 'string')])];
  if (!out.mobile && oldLead.mobile) out.mobile = oldLead.mobile;
  // Emails: old ones read from the listing or the website (published), never a guessed owner address.
  const oldDm = oldLead.decisionMaker;
  const guessed = oldDm?.email && (GUESS_SOURCE.test(oldDm.emailSource || '') || !['website', 'published'].includes(oldDm.emailSource)) ? oldDm.email : null;
  const emails = [...(out.emails || [])];
  for (const e of oldLead.emails || []) {
    if (!e?.email || e.email === guessed || emails.some((x) => x.email === e.email)) continue;
    if (!['listing', 'website'].includes(e.source)) continue;
    if (['invalid', 'no-mx'].includes(e.status)) continue;
    emails.push({ email: e.email, source: e.source, page: e.page || null, type: e.type || typeOf(e.email, out.domain), status: e.status === 'valid' ? 'verified' : e.status === 'catch-all' ? 'catch_all' : null, kept: true });
  }
  out.emails = emails;
  if (!out.email) {
    const best = emails.find((e) => e.type === 'personal') || emails.find((e) => e.type === 'generic') || emails[0];
    if (best) { out.email = best.email; out.emailType = best.type; out.emailStatus = best.status === 'verified' ? 'verified' : best.type === 'generic' ? 'generic' : 'found'; }
  }
  // An owner address published on the site for the SAME person the engine names again is a real fact.
  if (out.decisionMaker && !out.decisionMaker.email && oldDm?.email && oldDm.emailSource === 'website' && sameFullName(oldDm.name, out.decisionMaker.name)) {
    out.decisionMaker = { ...out.decisionMaker, email: oldDm.email, emailStatus: 'found', emailSource: 'published', emailUrl: oldLead.emails?.find((e) => e.email === oldDm.email)?.page || null };
  }
  out.socials = { ...(oldLead.socials || {}), ...(out.socials || {}) };
  if (out.socials.linkedinPeople == null) out.socials.linkedinPeople = [];
  out.linkedin = out.decisionMaker?.linkedin || out.socials.linkedinCompany || null;
  out.domain = out.domain || oldLead.domain || null;
  out.reenrich = {
    at: new Date().toISOString(),
    ownerBefore: oldDm?.name ? (!out.decisionMaker ? 'removed' : sameFullName(oldDm.name, out.decisionMaker.name) ? 'same' : 'replaced') : 'none',
    guessedEmailDropped: Boolean(guessed),
  };
  out.score = leadScore(out);
  return out;
}

/** The lead without its research trail (list views); the full lead is fetched for the detail view. */
export function slimLead(lead) {
  if (!lead?.engine?.trace) return lead;
  const { trace: t, ...engine } = lead.engine;
  return { ...lead, engine: { ...engine, traceCount: t.length } };
}
