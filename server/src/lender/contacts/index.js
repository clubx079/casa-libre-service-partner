// Contacts stage: business emails/phones/WhatsApp, the owner's email (with an honest status) and phone,
// LinkedIn company/owner pages and social profiles.
import * as cheerio from 'cheerio';
import { extractWhatsApp, isGenericEmail } from '../../extract.js';
import { cachedFetch } from '../people/cache.js';
import { loadLenderSite } from '../people/site.js';
import { findSecPeople } from '../people/sec.js';
import { findAaplListing } from '../people/aapl.js';
import { applyResearch } from '../research.js';
import { nameParts, normToken, sameFullName } from '../people/names.js';
import { collectSiteEmails, ownerEmailCandidates, isFreemail, emailBelongsTo } from './emails.js';
import { collectSitePhones, ownerPhoneFromPages, vcardLinks, parseVcard, toPhone, phoneNearName } from './phones.js';
import { findAuthorPage } from './author.js';
import { collectSocials } from './socials.js';
import { verifyCandidates, smtpVerify, port25Open } from './verify.js';

function addPhone(list, p) {
  if (p && p.e164 && !list.some((x) => x.e164 === p.e164)) list.push(p);
}

/** Decide the owner email object from candidates + verification. Exported for tests. */
export function decideOwnerEmail({ published, format, candidates }, statuses, method) {
  if (!candidates.length) return { email: null, note: null };
  if (published) {
    const status = statuses[published.value] || 'unknown';
    // 'published' = on the lender's own site; 'published_web' = a third-party page; 'grok_published' = a page Grok cited.
    const src = published.kind === 'web' ? 'published_web' : published.kind === 'grok' ? 'grok_published' : 'published';
    return { email: { value: published.value, status, source: src, url: published.url }, note: method ? null : 'owner email published but not verifiable from here' };
  }
  const source = format ? 'company-format' : 'pattern-guess';
  const verified = candidates.find((e) => statuses[e] === 'verified');
  if (verified) return { email: { value: verified, status: 'verified', source: `${source}+${method}`, url: null }, note: null };
  if (candidates.some((e) => statuses[e] === 'catch_all')) {
    // Show the most likely pattern that was not itself rejected.
    const pick = candidates.find((e) => statuses[e] !== 'invalid') || candidates[0];
    return { email: { value: pick, status: 'catch_all', source, url: null }, note: 'domain accepts any address (catch-all): owner email is a guess' };
  }
  const checked = candidates.filter((e) => statuses[e] && statuses[e] !== 'unknown');
  if (checked.length && checked.every((e) => statuses[e] === 'invalid')) {
    const left = candidates.find((e) => statuses[e] === 'unknown' || !statuses[e]);
    if (!left) return { email: null, note: `no mailbox found for the owner (${checked.length} patterns rejected)` };
    return { email: { value: left, status: 'guess', source, url: null }, note: `${checked.length} pattern(s) rejected; remaining one unchecked` };
  }
  return { email: { value: candidates[0], status: 'guess', source, url: null }, note: null };
}

/**
 * Fill lender.contacts, lender.linkedin, lender.socials.
 * opts: { fetch, render, offline, site, mv, smtp, verifyBusiness }
 */
export async function findContacts(lender, opts = {}) {
  lender.notes = lender.notes || [];
  const note = (m) => { if (!lender.notes.includes(`contacts: ${m}`)) lender.notes.push(`contacts: ${m}`); };
  lender.contacts = lender.contacts || {};
  lender.contacts.business = lender.contacts.business || { emails: [], phones: [], whatsapp: [] };
  lender.contacts.owner = lender.contacts.owner || { email: null, phone: null };
  lender.linkedin = lender.linkedin || { company: null, owner: null };
  lender.socials = lender.socials || { instagram: null, facebook: null, x: null, youtube: null, tiktok: null };
  const biz = lender.contacts.business;
  biz.emails = biz.emails || []; biz.phones = biz.phones || []; biz.whatsapp = biz.whatsapp || [];
  const domain = lender.domain || null;

  const site = opts.site || await loadLenderSite(lender, opts).catch((e) => ({ error: e.message, all: [], team: [] }));
  const pages = site.all || [];
  if (!pages.length) note(`website: ${site.error || 'not loaded'}`);
  const dm = lender.decisionMaker;
  const people = lender.people || [];

  // The site's own author page for the owner (blog byline): email, phone, LinkedIn in the bio.
  const author = dm && !opts.skipAuthor ? await findAuthorPage(lender, dm, { site, fetch: opts.fetch, offline: opts.offline }).catch(() => null) : null;

  // ---- business emails ----
  const siteEmails = collectSiteEmails(author ? [...pages, author] : pages, domain);
  if (lender.nmls?.email) siteEmails.push({ value: String(lender.nmls.email).toLowerCase(), url: lender.nmls.url || null, kind: 'nmls' });
  // Addresses on the lender's domain that the people stage saw in search results (press, interviews).
  const webEmails = (lender.mentions?.emails || []).filter((e) => e?.value && e.url && !siteEmails.some((x) => x.value === e.value)).map((e) => ({ value: String(e.value).toLowerCase(), url: e.url, kind: 'web' }));
  // An owner address the Grok bot found published (kept across contact re-runs; verified below like any other).
  const prevOwner = lender.contacts.owner.email;
  // Grok's owner contacts belong to the person Grok named; drop them if the decision maker changed since.
  const grokPerson = lender.grok?.findings?.decisionMakerName;
  const grokSamePerson = Boolean(dm) && (!grokPerson || sameFullName(grokPerson, dm.name));
  const grokEmails = prevOwner && /^grok/.test(prevOwner.source || '') && prevOwner.url && dm && emailBelongsTo(prevOwner.value, dm, people)
    ? [{ value: prevOwner.value, url: prevOwner.url, kind: 'grok' }] : [];
  // ---- owner email ----
  let ownerEmail = null;
  let smtpUnreliable = false;
  const controls = siteEmails.filter((e) => domain && e.value.endsWith('@' + domain)).sort((a, b) => isGenericEmail(b.value) - isGenericEmail(a.value)).map((e) => e.value);
  if (dm) {
    const cand = ownerEmailCandidates({ dm, people, emails: [...siteEmails, ...webEmails, ...grokEmails], domain });
    let statuses = {}; let method = null;
    if (cand.candidates.length) {
      const checkDomain = (cand.candidates[0].split('@')[1]) || domain;
      // Pattern guesses on a freemail domain make no sense.
      if (!cand.published && isFreemail(cand.candidates[0])) cand.candidates = [];
      else {
        const v = await verifyCandidates(checkDomain, cand.published ? cand.candidates : cand.candidates.slice(0, 6), { mv: opts.mv, smtp: opts.smtp, controls: checkDomain === domain ? controls : [] });
        ({ statuses, method } = v);
        if (v.unreliable) { smtpUnreliable = true; note('mail server rejected addresses the lender publishes; SMTP rejections ignored'); }
      }
    }
    const decided = decideOwnerEmail(cand, statuses, method);
    ownerEmail = decided.email;
    // A Grok-cited address that does not follow a name pattern still beats a pattern guess.
    if (prevOwner && /^grok/.test(prevOwner.source || '') && prevOwner.url && !grokEmails.length && grokSamePerson
      && (!ownerEmail || !/^published|^grok/.test(ownerEmail.source)) && ownerEmail?.status !== 'verified') ownerEmail = prevOwner;
    if (decided.note) note(decided.note);
    if (!method && cand.candidates.length && !cand.published) note('owner email not verifiable (no MillionVerifier key, SMTP unavailable) — status guess');
  }
  lender.contacts.owner.email = ownerEmail;

  for (const e of webEmails) {
    if (ownerEmail && e.value === ownerEmail.value) continue;
    if (!biz.emails.some((x) => x.value === e.value)) biz.emails.push({ value: e.value, source: 'search', url: e.url, status: 'unknown', generic: isGenericEmail(e.value) });
  }
  for (const e of siteEmails) {
    if (ownerEmail && e.value === ownerEmail.value) continue;
    if (!biz.emails.some((x) => x.value === e.value)) {
      biz.emails.push({ value: e.value, source: e.kind === 'nmls' ? 'nmls' : 'website', url: e.url, status: 'unknown', generic: isGenericEmail(e.value) });
    }
  }
  // Business emails on the lender domain: one SMTP session (free) when port 25 works; MillionVerifier only on request.
  const onDomain = biz.emails.filter((e) => domain && e.value.endsWith('@' + domain) && e.status === 'unknown');
  if (onDomain.length && (opts.verifyBusiness || (opts.smtp || (await port25Open())))) {
    const { statuses } = opts.verifyBusiness
      ? await verifyCandidates(domain, onDomain.map((e) => e.value), { mv: opts.mv, smtp: opts.smtp, maxMv: 5 })
      : { statuses: await (opts.smtp || smtpVerify)(domain, onDomain.map((e) => e.value)) };
    // Every published address "invalid" = the server rejects everyone (or blocks us), not dead mailboxes.
    const allRejected = onDomain.every((e) => statuses[e.value] === 'invalid');
    if (allRejected || smtpUnreliable) {
      for (const e of onDomain) e.status = statuses[e.value] === 'invalid' ? 'unknown' : (statuses[e.value] || 'unknown');
      if (allRejected) note('mail server rejected every published address; statuses left unknown');
    } else for (const e of onDomain) e.status = statuses[e.value] || 'unknown';
  }

  // ---- phones ----
  for (const p of collectSitePhones(pages)) addPhone(biz.phones, p);
  const sec = opts.skipSec ? null : await findSecPeople(lender, { fetch: opts.fetch, offline: opts.offline }).catch(() => null);
  for (const p of sec?.phones || []) addPhone(biz.phones, { ...toPhone(p.value), source: 'sec_form_d', url: p.url });
  if (lender.nmls?.phone) addPhone(biz.phones, { ...toPhone(lender.nmls.phone), source: 'nmls', url: lender.nmls.url || null });
  const aapl = opts.skipAapl ? null : await findAaplListing(lender, { fetch: opts.fetch, offline: opts.offline }).catch(() => null);
  const aaplPhone = aapl?.phone ? toPhone(aapl.phone) : null;
  const mainLines = new Set([...biz.phones.map((p) => p.e164), toPhone(lender.signals?.gbp?.phone || '')?.e164].filter(Boolean));
  if (aaplPhone) addPhone(biz.phones, { ...aaplPhone, source: 'aapl', url: aapl.url });
  for (const page of pages) for (const w of extractWhatsApp(cheerio.load(page.html))) if (!biz.whatsapp.includes(w)) biz.whatsapp.push(w);

  // ---- owner phone ----
  if (dm) {
    const home = site.home ? collectSitePhones([site.home]).map((p) => p.e164) : [];
    const ownPages = [...(site.team || []), ...(site.contact || [])];
    if (author) ownPages.push(author);
    let phone = ownerPhoneFromPages(ownPages, dm, people, home);
    if (phone) phone.confidence = 'confirmed';
    if (!phone) {
      for (const url of vcardLinks(ownPages).slice(0, 4)) {
        const r = await (opts.fetch || cachedFetch)(url, { ns: 'lender-vcard', minIntervalMs: 800, offline: opts.offline });
        if (r.status !== 200) continue;
        const card = parseVcard(r.body);
        if (card.name && sameFullName(card.name, dm.name) && card.phones.length) {
          const best = card.phones.find((p) => p.kind === 'cell') || card.phones.find((p) => !home.includes(p.e164));
          if (best) { phone = { value: best.value, e164: best.e164, type: best.type, source: 'website-vcard', url, confidence: 'confirmed' }; break; }
        }
      }
    }
    for (const p of lender.nmls?.people || []) {
      if (!phone && p.phone && sameFullName(p.name, dm.name)) { const x = toPhone(p.phone); if (x) phone = { ...x, source: 'nmls', url: p.url || lender.nmls.url || null, confidence: 'confirmed' }; }
    }
    // A number printed right next to the owner's name in a search result (press release "contact John Doe at ...").
    if (!phone) {
      for (const h of lender.mentions?.hits || []) {
        if (!sameFullName(h.name, dm.name)) continue;
        const x = phoneNearName(h.quote, dm.name);
        if (x && !mainLines.has(x.e164) && !home.includes(x.e164)) { phone = { ...x, source: 'search_mention', url: h.url, confidence: 'likely' }; break; }
      }
    }
    // The AAPL listing's number, filled in by the member: the owner's line only when the member is the decision
    // maker and it is not the company's main / toll-free line.
    if (!phone && aaplPhone && aapl.member && sameFullName(aapl.member, dm.name) && !mainLines.has(aaplPhone.e164) && aaplPhone.type !== 'toll_free') {
      phone = { ...aaplPhone, source: 'aapl_listing', url: aapl.url, confidence: 'likely' };
    }
    const prev = lender.contacts.owner.phone;
    if (!phone && prev && /^grok/.test(prev.source || '') && grokSamePerson) phone = prev; // keep what the Grok bot found published
    lender.contacts.owner.phone = phone ? { value: phone.value, e164: phone.e164, type: phone.type, source: phone.source, url: phone.url, confidence: phone.confidence || 'likely' } : null;
  }

  // ---- LinkedIn + socials ----
  const soc = collectSocials(pages);
  for (const [k, v] of Object.entries(soc.socials)) if (v && !lender.socials[k]) lender.socials[k] = v;
  if (soc.linkedinCompany) lender.linkedin.company = { url: soc.linkedinCompany, confidence: 'confirmed', source: 'website' };
  if (dm && lender.linkedin.owner?.confidence !== 'confirmed') {
    const { first, last } = nameParts(dm.name);
    const mine = soc.linkedinPeople.filter((u) => { const s = normToken(u.split('/in/')[1] || ''); return s.includes(normToken(first)) && s.includes(normToken(last)); });
    if (mine.length === 1) lender.linkedin.owner = { url: mine[0], confidence: 'confirmed', source: 'website' };
    else if (author?.linkedin) lender.linkedin.owner = { url: author.linkedin, confidence: 'confirmed', source: 'website-author' };
  }

  lender.stages = lender.stages || {};
  lender.stages.contacts = new Date().toISOString();
  applyResearch(lender);
  return lender;
}
