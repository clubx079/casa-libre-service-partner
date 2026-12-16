// Contacts stage: business emails/phones/WhatsApp, the owner's email (only a REAL address: published on a page we
// can link to, or a mailbox the mail server confirmed on a non-catch-all domain) and phone, LinkedIn company/owner
// pages and social profiles. Every layer tried is written to the research trail (lender.trace, see ../trace.js).
import { isGenericEmail } from '../../extract.js';
import { cachedFetch } from '../people/cache.js';
import { loadLenderSite, renderSitePage } from '../people/site.js';
import { findSecPeople } from '../people/sec.js';
import { findAaplListing } from '../people/aapl.js';
import { applyResearch } from '../research.js';
import { nameParts, normToken, sameFullName } from '../people/names.js';
import { trace, clearTrace, TOOLS } from '../trace.js';
import { collectSiteEmails, ownerEmailCandidates, isFreemail, emailBelongsTo, isPlaceholderEmail } from './emails.js';
import { collectSitePhones, ownerPhoneFromPages, vcardLinks, parseVcard, toPhone, phoneNearName } from './phones.js';
import { findAuthorPage } from './author.js';
import { collectSocials } from './socials.js';
import { loadSitemapPages } from './sitemap.js';
import { searchDomainEmails } from './websearch.js';
import { findBiggerPocketsProfile } from './biggerpockets.js';
import { verifyCandidates, smtpVerify, port25Open, millionVerify, knownCatchAll } from './verify.js';
import { leadQualityFor } from '../../paid/gate.js';
import { canStillBeGood, noteWorth } from '../../paid/worth.js';
import { runEnrichesAll, runGoodRule } from '../../paid/index.js';
import { lenderCountry, isUsRecord, usOnlyReason } from '../schema.js';
import { collectWhatsApp, normalizeWhatsApp, addWhatsApp } from './whatsapp.js';

const STAGE = 'contacts';
const FIELDS = ['owner_email', 'owner_phone', 'business_email', 'business_phone', 'company_linkedin', 'owner_linkedin', 'socials'];

function addPhone(list, p) {
  if (p && p.e164 && !list.some((x) => x.e164 === p.e164)) { list.push(p); return true; }
  return false;
}

const CONTACT_PAGE = /contact|about|locations?|offices?|reach|get-in-touch|connect|nosotros|quienes|sobre|sucursal|oficina|empresa|ubicaci|fale-conosco|contato/i;
const pathOf = (u) => { try { return new URL(u).pathname; } catch { return ''; } };

const list = (arr, n = 4) => { const a = [...new Set(arr)]; return a.length > n ? `${a.slice(0, n).join(', ')} (+${a.length - n} more)` : a.join(', '); };

/** Trail for a lender whose contacts stage did not run (pipeline: lender already capped to C). */
export function traceContactsSkipped(lender, reason) {
  clearTrace(lender, STAGE);
  for (const field of FIELDS) trace(lender, { stage: STAGE, field, layer: 'Contacts stage', tool: TOOLS.rules, result: 'skipped', detail: reason });
  // The site's own number the signals stage already read costs nothing: keep it even on a lead we do not search.
  const sig = signalsSitePhones(lender);
  if (sig.length) {
    lender.contacts = lender.contacts || {};
    lender.contacts.business = lender.contacts.business || { emails: [], phones: [], whatsapp: [] };
    lender.contacts.business.phones = lender.contacts.business.phones || [];
    for (const p of sig) addPhone(lender.contacts.business.phones, p);
    trace(lender, { stage: STAGE, field: 'business_phone', layer: SIG_LAYER, tool: TOOLS.fetch, result: 'found', detail: list(sig.map((p) => p.value)), url: sig[0].url });
    trace(lender, { stage: STAGE, field: 'business_phone', layer: 'Final answer', tool: TOOLS.rules, result: 'found', detail: list(lender.contacts.business.phones.map((p) => `${p.value} (${p.source})`)), url: lender.contacts.business.phones[0].url });
  }
  const wa = signalsSiteWhatsApp(lender);
  if (wa.length) {
    lender.contacts = lender.contacts || {};
    lender.contacts.business = lender.contacts.business || { emails: [], phones: [], whatsapp: [] };
    const list = lender.contacts.business.whatsapp = normalizeWhatsApp(lender.contacts.business.whatsapp, lender.website || null, lenderCountry(lender));
    for (const w of wa) addWhatsApp(list, w);
  }
}

/** WhatsApp numbers the signals stage saw on the lender's own pages (lender.signals.site.whatsapp). Exported for tests. */
export function signalsSiteWhatsApp(lender) {
  return (lender?.signals?.site?.whatsapp || []).filter((w) => w?.e164).map((w) => ({ value: w.value || w.e164, e164: w.e164, source: 'website', url: w.url || lender.website || null, how: `signals ${w.how || 'site'}` }));
}

const SIG_LAYER = 'Signals stage site check (home, contact, apply, rendered home)';
/**
 * Phones the signals stage read on the lender's own site (lender.signals.site.phones). Records written by the
 * current site check carry a type and are fax / agency filtered; older ones are trusted only for tel: links.
 * Exported for tests.
 */
export function signalsSitePhones(lender) {
  const out = [];
  for (const p of lender?.signals?.site?.phones || []) {
    if (!p?.e164 || (!p.type && p.source !== 'tel-link')) continue;
    const x = toPhone(p.e164, lenderCountry(lender), p.type === 'mobile' ? 'cell' : '');
    if (x && !out.some((o) => o.e164 === x.e164)) out.push({ ...x, source: 'website', url: p.url || lender.website || null, how: `signals ${p.source || 'site'}` });
  }
  return out;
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
  // Only REAL addresses: published on a page (above) or a mailbox the mail server confirmed exists.
  // Never a pattern guess, and never a pattern on a catch-all domain (the server accepts any address there).
  const source = format ? 'company-format' : 'pattern';
  const verified = candidates.find((e) => statuses[e] === 'verified');
  if (verified) return { email: { value: verified, status: 'verified', source: `${source}+${method}`, url: null }, note: null };
  if (candidates.some((e) => statuses[e] === 'catch_all')) return { email: null, note: 'no published owner email; domain accepts any address (catch-all), so no address can be confirmed' };
  const checked = candidates.filter((e) => statuses[e] && statuses[e] !== 'unknown');
  if (checked.length && checked.every((e) => statuses[e] === 'invalid')) return { email: null, note: `no mailbox found for the owner (${checked.length} patterns rejected)` };
  return { email: null, note: 'no published owner email and no mailbox check possible' };
}

/**
 * Fill lender.contacts, lender.linkedin, lender.socials.
 * opts: { fetch, render (false = no browser), renderPage (tests), offline, site, mv, smtp, search, verifyBusiness,
 *         skipAuthor, skipSec, skipAapl, skipSitemap, skipWebSearch, skipBiggerPockets }
 */
export async function findContacts(lender, opts = {}) {
  lender.notes = lender.notes || [];
  const note = (m) => { if (!lender.notes.includes(`contacts: ${m}`)) lender.notes.push(`contacts: ${m}`); };
  const t = (field, layer, tool, result, detail = null, url = null) => trace(lender, { stage: STAGE, field, layer, tool, result, detail, url });
  clearTrace(lender, STAGE);
  lender.contacts = lender.contacts || {};
  lender.contacts.business = lender.contacts.business || { emails: [], phones: [], whatsapp: [] };
  lender.contacts.owner = lender.contacts.owner || { email: null, phone: null };
  lender.linkedin = lender.linkedin || { company: null, owner: null };
  lender.socials = lender.socials || { instagram: null, facebook: null, x: null, youtube: null, tiktok: null };
  const biz = lender.contacts.business;
  biz.emails = biz.emails || []; biz.phones = biz.phones || []; biz.whatsapp = biz.whatsapp || [];
  const domain = lender.domain || null;
  const offline = opts.offline || process.env.LENDER_OFFLINE === '1';
  // Web search: the free helper (cached). Tests and offline runs pass their own or none.
  let search = opts.search;
  if (search === undefined) search = offline ? null : (await import('../people/index.js')).defaultSearch;
  const fetchOpts = { fetch: opts.fetch, offline: opts.offline };
  // Country of the business: local phone numbers, and US-only sources (SEC, NMLS, AAPL, BiggerPockets) are skipped elsewhere.
  const country = lenderCountry(lender);
  const us = isUsRecord(lender);
  const usOnly = usOnlyReason(lender);
  const business = lender.kind === 'business';
  const siteWord = business ? 'Business' : 'Lender';
  if (!us) opts = { ...opts, skipSec: true, skipAapl: true, skipBiggerPockets: true };
  const skipWhy = (usSource) => (usSource && !us ? usOnly : 'disabled for this run');

  // ---- the lender's own site ----
  const site = opts.site || await loadLenderSite(lender, opts).catch((e) => ({ error: e.message, all: [], team: [] }));
  const pages = site.all || [];
  const siteLayer = `${siteWord} website (home, about/team, contact pages)`;
  const siteUrl = site.home?.url || lender.website || null;
  if (!pages.length) {
    note(`website: ${site.error || 'not loaded'}`);
    for (const f of ['business_email', 'business_phone', 'owner_email', 'owner_phone', 'company_linkedin', 'socials']) t(f, siteLayer, TOOLS.fetch, site.robots ? 'skipped' : /refus|block/i.test(site.error || '') ? 'blocked' : 'failed', site.error || 'website not loaded', siteUrl);
  }
  const dm = lender.decisionMaker;
  const people = lender.people || [];
  if (!dm) for (const f of ['owner_email', 'owner_phone', 'owner_linkedin']) t(f, 'Owner contact search', TOOLS.rules, 'skipped', 'no decision maker yet');

  // The site's own author page for the owner (blog byline): email, phone, LinkedIn in the bio.
  let author = null;
  if (dm && pages.length) {
    if (opts.skipAuthor) t('owner_email', `Author page on the ${siteWord.toLowerCase()} blog`, TOOLS.fetch, 'skipped', 'disabled for this run');
    else author = await findAuthorPage(lender, dm, { site, fetch: opts.fetch, offline: opts.offline }).catch(() => null);
  }

  // Sitemap: the owner's bio page, staff/contact pages the menu does not link, vCards.
  let extra = { pages: [], vcards: [], status: 'skipped', detail: opts.skipSitemap ? 'disabled for this run' : 'website not loaded' };
  if (pages.length && !opts.skipSitemap) {
    extra = await loadSitemapPages(lender, site, dm, fetchOpts).catch((e) => ({ pages: [], vcards: [], status: 'failed', detail: e.message, tried: [] }));
  }
  const smLayer = `${siteWord} sitemap pages (owner bio, staff, contact)`;
  const smResult = (found) => (found ? 'found' : ['blocked', 'failed', 'skipped'].includes(extra.status) ? extra.status : 'none');

  // ---- business phones (right after the site is read: a slow layer below must never cost the site's number) ----
  const sitePhones = collectSitePhones(pages, country);
  const phoneList = (arr) => list(arr.map((p) => `${p.value}${p.type === 'mobile' ? ' (cell, labelled on the page)' : ''}${p.how && p.how !== 'text' ? ` [${p.how}]` : ''}`));
  if (pages.length) {
    const read = `${pages.length} page(s) read: ${list(pages.map((p) => `${p.kind || 'page'}${p.rendered ? ' (rendered)' : ''}${p.probed ? ' (/contact path)' : ''}`), 6)}`;
    t('business_phone', siteLayer, TOOLS.fetch, sitePhones.length ? 'found' : 'none', sitePhones.length ? `${phoneList(sitePhones)} (${read})` : `no phone number (tel link, schema.org or text) on the ${read}${site.contact?.length ? '' : '; no contact page found'}`, sitePhones[0]?.url || siteUrl);
    // Contact / about / office pages listed only in the sitemap.
    const smContact = (extra.pages || []).filter((p) => CONTACT_PAGE.test(pathOf(p.url)));
    const smPhones = sitePhones.length ? [] : collectSitePhones(smContact, country);
    t('business_phone', smLayer, TOOLS.fetch, sitePhones.length ? 'skipped' : smResult(smPhones.length), sitePhones.length ? 'site pages already show a phone'
      : smPhones.length ? phoneList(smPhones) : smContact.length ? `no phone on ${smContact.length} contact/about page(s) from the sitemap` : extra.detail || 'no contact/about page in the sitemap', smPhones[0]?.url || null);
    sitePhones.push(...smPhones);
    // JS-built pages: the plain HTML showed no number; render the contact page and the homepage once.
    const rLayer = 'Rendered pages (JavaScript, contact + home)';
    const canRender = opts.render !== false && (Boolean(opts.renderPage) || !offline);
    const targets = [...new Set([...(site.contact || []), site.home].filter((p) => p && !p.rendered).map((p) => p.url))].slice(0, 2);
    if (sitePhones.length) t('business_phone', rLayer, TOOLS.browser, 'skipped', 'phone already found in the plain HTML');
    else if (!targets.length) t('business_phone', rLayer, TOOLS.browser, 'skipped', 'pages were already rendered by the browser');
    else if (!canRender) t('business_phone', rLayer, TOOLS.browser, 'skipped', 'browser rendering off for this run');
    else {
      const rendered = [];
      for (const u of targets) { const r = await renderSitePage(u, { fetch: opts.fetch, offline: opts.offline, renderPage: opts.renderPage }).catch(() => null); if (r) rendered.push(r); }
      const rp = collectSitePhones(rendered, country).filter((p) => !sitePhones.some((x) => x.e164 === p.e164));
      t('business_phone', rLayer, TOOLS.browser, rp.length ? 'found' : rendered.length ? 'none' : 'failed',
        rp.length ? phoneList(rp) : rendered.length ? `no phone on the rendered ${list(rendered.map((p) => p.url), 2)}` : 'render failed or robots.txt disallows it', rp[0]?.url || targets[0]);
      sitePhones.push(...rp);
    }
  }
  // Numbers the signals stage already read on the site (its apply page, its rendered homepage).
  const sigPhones = signalsSitePhones(lender).filter((p) => !sitePhones.some((x) => x.e164 === p.e164));
  t('business_phone', SIG_LAYER, TOOLS.fetch, sigPhones.length ? 'found' : lender.signals?.site?.reachable ? 'none' : 'skipped',
    sigPhones.length ? phoneList(sigPhones) : lender.signals?.site?.reachable ? 'nothing the pages above did not show' : 'signals stage did not read the site', sigPhones[0]?.url || null);
  sitePhones.push(...sigPhones);
  for (const p of sitePhones) addPhone(biz.phones, p);
  const gbp = lender.signals?.gbp;
  const gbpPhone = gbp?.phone ? toPhone(gbp.phone, country) : null;
  if (gbpPhone) {
    const added = addPhone(biz.phones, { ...gbpPhone, source: 'google_profile', url: gbp.url || null });
    const onSite = sitePhones.some((p) => p.e164 === gbpPhone.e164);
    t('business_phone', 'Google Maps business profile', TOOLS.browser, 'found', `${gbpPhone.value}${onSite ? ' (same number as the site)' : added ? '' : ' (already listed)'}`, gbp.url || null);
  } else t('business_phone', 'Google Maps business profile', TOOLS.browser, gbp ? 'none' : 'skipped', gbp ? 'profile shows no phone' : 'no Google profile matched (signals stage)');
  if (opts.skipSec) t('business_phone', 'SEC Form D filing', TOOLS.sec, 'skipped', skipWhy(true));
  else {
    const sec = await findSecPeople(lender, { fetch: opts.fetch, offline: opts.offline }).catch(() => null);
    const sp = (sec?.phones || []).map((p) => ({ ...toPhone(p.value), source: 'sec_form_d', url: p.url })).filter((p) => p.e164);
    for (const p of sp) addPhone(biz.phones, p);
    t('business_phone', 'SEC Form D filing', TOOLS.sec, sp.length ? 'found' : sec ? 'none' : 'failed', sp.length ? list(sp.map((p) => p.value)) : sec ? 'no Form D phone for this company' : 'EDGAR lookup failed', sp[0]?.url || null);
  }
  if (lender.nmls?.phone) addPhone(biz.phones, { ...toPhone(lender.nmls.phone), source: 'nmls', url: lender.nmls.url || null });
  if (!us) t('business_phone', 'NMLS record', TOOLS.rules, 'skipped', usOnly);
  else t('business_phone', 'NMLS record', TOOLS.rules, lender.nmls?.phone ? 'found' : lender.nmls ? 'none' : 'skipped', lender.nmls?.phone ? String(lender.nmls.phone) : lender.nmls ? 'NMLS record has no phone' : 'no NMLS record for this lender', lender.nmls?.url || null);
  const aapl = opts.skipAapl ? null : await findAaplListing(lender, { fetch: opts.fetch, offline: opts.offline }).catch(() => null);
  const aaplPhone = aapl?.phone ? toPhone(aapl.phone) : null;
  const mainLines = new Set([...biz.phones.map((p) => p.e164), gbpPhone?.e164].filter(Boolean));
  if (aaplPhone) addPhone(biz.phones, { ...aaplPhone, source: 'aapl', url: aapl.url });
  t('business_phone', 'AAPL member directory', TOOLS.fetch, aaplPhone ? 'found' : opts.skipAapl ? 'skipped' : 'none', aaplPhone ? aaplPhone.value : opts.skipAapl ? skipWhy(true) : aapl ? 'listing has no phone' : 'no AAPL listing for this lender', aapl?.url || null);
  // WhatsApp: links and "WhatsApp: +1 ..." text on the site (and the sitemap pages), each with its page. A number in
  // the owner's own card is the owner's; the rest are the company's.
  biz.whatsapp = normalizeWhatsApp(biz.whatsapp, lender.website || null, country);
  const wa = collectWhatsApp([...pages, ...(extra.pages || [])], { dm, people, country });
  const waSig = signalsSiteWhatsApp(lender).filter((w) => w.e164 !== wa.owner?.e164);
  const waNew = [...wa.business, ...waSig].filter((w) => addWhatsApp(biz.whatsapp, w));
  if (pages.length || waSig.length) {
    t('business_phone', `WhatsApp links / numbers on the ${siteWord.toLowerCase()} site`, TOOLS.fetch, waNew.length || wa.business.length || waSig.length ? 'found' : 'none',
      wa.business.length || waSig.length ? `WhatsApp ${list([...wa.business, ...waSig].map((w) => w.value))}` : 'no WhatsApp link or number on the pages read', (wa.business[0] || waSig[0])?.url || siteUrl);
  }
  if (biz.phones.length) {
    // Confirmed = the same number published by two independent sources (site + Google profile, filing, ...).
    const seenBy = (e164) => new Set(biz.phones.filter((p) => p.e164 === e164).map((p) => p.source)).size + (gbpPhone?.e164 === e164 && biz.phones.some((p) => p.e164 === e164 && p.source !== 'google_profile') ? 1 : 0);
    t('business_phone', 'Final answer', TOOLS.rules, biz.phones.some((p) => seenBy(p.e164) >= 2) ? 'confirmed' : 'found', list(biz.phones.map((p) => `${p.value} (${p.source})`)), biz.phones[0].url);
  } else t('business_phone', 'Final answer', TOOLS.rules, 'none', 'no published business phone found');


  // ---- emails published anywhere we read ----
  const ownPages = [...pages, ...(author ? [author] : []), ...extra.pages];
  const siteEmails = collectSiteEmails(ownPages, domain);
  const fromMain = siteEmails.filter((e) => pages.some((p) => p.url === e.url));
  const fromExtra = siteEmails.filter((e) => extra.pages.some((p) => p.url === e.url));
  if (pages.length) {
    t('business_email', siteLayer, TOOLS.fetch, fromMain.length ? 'found' : 'none', fromMain.length ? list(fromMain.map((e) => e.value)) : `no address on ${pages.length} pages`, fromMain[0]?.url || siteUrl);
    t('business_email', smLayer, TOOLS.fetch, smResult(fromExtra.length), fromExtra.length ? list(fromExtra.map((e) => e.value)) : extra.detail || 'nothing new', fromExtra[0]?.url || null);
  }
  if (lender.nmls?.email) siteEmails.push({ value: String(lender.nmls.email).toLowerCase(), url: lender.nmls.url || null, kind: 'nmls' });
  if (!us) t('business_email', 'NMLS record', TOOLS.rules, 'skipped', usOnly);
  else t('business_email', 'NMLS record', TOOLS.rules, lender.nmls?.email ? 'found' : lender.nmls ? 'none' : 'skipped', lender.nmls?.email ? String(lender.nmls.email).toLowerCase() : lender.nmls ? 'NMLS record has no email' : 'no NMLS record for this lender', lender.nmls?.url || null);

  // Addresses on the lender's domain that the people stage saw in search results (press, interviews).
  const webEmails = (lender.mentions?.emails || []).filter((e) => e?.value && e.url && !isPlaceholderEmail(e.value) && !siteEmails.some((x) => x.value === e.value)).map((e) => ({ value: String(e.value).toLowerCase(), url: e.url, kind: 'web' }));
  const mentionEmails = [...webEmails];
  t('business_email', 'Search results seen by the people stage', TOOLS.search, webEmails.length ? 'found' : lender.mentions ? 'none' : 'skipped', webEmails.length ? list(webEmails.map((e) => e.value)) : lender.mentions ? 'no lender-domain address in the result snippets' : 'people stage ran no web search', webEmails[0]?.url || null);

  // "@domain" on other web pages (press releases, directories, podcasts): for the owner, or when the site has none.
  let domainSearch = { emails: [], phone: null, status: 'skipped', detail: 'site publishes addresses and there is no owner to look for' };
  if (opts.skipWebSearch) domainSearch = { emails: [], phone: null, status: 'skipped', detail: 'disabled for this run' };
  else if (dm || !siteEmails.length) domainSearch = await searchDomainEmails(lender, dm, { search, fetch: opts.fetch, offline: opts.offline }).catch((e) => ({ emails: [], phone: null, status: 'failed', detail: e.message }));
  const dsEmails = domainSearch.emails.filter((e) => !isPlaceholderEmail(e.value) && !siteEmails.some((x) => x.value === e.value) && !webEmails.some((x) => x.value === e.value));
  const dsLayer = 'Web search "@domain" (press, directories, podcasts)';
  t('business_email', dsLayer, TOOLS.search, dsEmails.length ? 'found' : domainSearch.status === 'ok' ? 'none' : domainSearch.status, dsEmails.length ? list(dsEmails.map((e) => e.value)) : domainSearch.detail, dsEmails[0]?.url || null);
  webEmails.push(...dsEmails);

  // The owner's own BiggerPockets profile (phone / email in the signature).
  let bp = { status: 'skipped', detail: 'no decision maker yet', profile: null };
  if (dm) bp = opts.skipBiggerPockets ? { status: 'skipped', detail: skipWhy(true), profile: null } : await findBiggerPocketsProfile(lender, dm, { search, fetch: opts.fetch, offline: opts.offline }).catch((e) => ({ status: 'failed', detail: e.message, profile: null }));
  const bpEmails = (bp.profile?.emails || []).filter((e) => !isPlaceholderEmail(e) && ((domain && e.endsWith('@' + domain)) || (isFreemail(e) && dm && emailBelongsTo(e, dm, people))))
    .filter((e) => !siteEmails.some((x) => x.value === e) && !webEmails.some((x) => x.value === e)).map((e) => ({ value: e, url: bp.profile.url, kind: 'web' }));
  webEmails.push(...bpEmails);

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
  let smtpOpen = null;
  const canSmtp = async () => { if (smtpOpen === null) smtpOpen = opts.smtp ? true : await port25Open(); return smtpOpen; };
  const controls = siteEmails.filter((e) => domain && e.value.endsWith('@' + domain)).sort((a, b) => isGenericEmail(b.value) - isGenericEmail(a.value)).map((e) => e.value);
  // Daily schedule: MillionVerifier only while this lender can still be a good lead (src/paid/worth.js), asked again
  // after each answer. All free sources above were read first, so we know whether it publishes a business address.
  const rule = business ? null : runGoodRule();
  const usable = (e) => !['invalid', 'guess'].includes(e.status);
  const worthOwner = (published) => {
    const others = new Set([...biz.emails.filter(usable), ...webEmails, ...siteEmails].map((e) => e.value).filter((v) => v !== published?.value));
    return noteWorth(lender, canStillBeGood(lender, rule, 'owner_email', { businessEmails: others.size, ownerPublished: Boolean(published) }), 'owner_email');
  };
  if (rule && !dm) worthOwner(null);
  if (dm) {
    // Per-layer verdicts for the trail: was an address of the owner printed there?
    const ownerOn = (arr) => arr.find((e) => emailBelongsTo(e.value, dm, people));
    const mainOwner = ownerOn(fromMain);
    if (pages.length) t('owner_email', siteLayer, TOOLS.fetch, mainOwner ? 'found' : 'none', mainOwner ? `${mainOwner.value} published` : fromMain.length ? `${fromMain.length} address(es) on the site, none is ${dm.name}'s` : 'no address on the site', mainOwner?.url || siteUrl);
    if (pages.length && !opts.skipAuthor) {
      const a = author ? ownerOn(siteEmails.filter((e) => e.url === author.url)) : null;
      t('owner_email', `Author page on the ${siteWord.toLowerCase()} blog`, TOOLS.fetch, a ? 'found' : 'none', a ? `${a.value} published` : author ? 'author page has no address of the owner' : `no /author/ page for ${dm.name} linked from the site`, author?.url || null);
    }
    if (pages.length) { const s = ownerOn(fromExtra); t('owner_email', smLayer, TOOLS.fetch, smResult(s), s ? `${s.value} published` : extra.detail || 'nothing found', s?.url || null); }
    const mw = ownerOn(mentionEmails);
    t('owner_email', 'Search results seen by the people stage', TOOLS.search, mw ? 'found' : lender.mentions ? 'none' : 'skipped', mw ? `${mw.value} printed on ${mw.url}` : lender.mentions ? 'no address of the owner in the snippets' : 'people stage ran no web search', mw?.url || null);
    const ds = ownerOn(dsEmails);
    t('owner_email', dsLayer, TOOLS.search, ds ? 'found' : domainSearch.status === 'ok' ? 'none' : domainSearch.status, ds ? `${ds.value} printed on ${ds.url}` : domainSearch.status === 'ok' ? 'addresses found, none is the owner\'s' : domainSearch.detail, ds?.url || null);
    const bo = ownerOn(bpEmails);
    t('owner_email', 'BiggerPockets profile', `${TOOLS.search} + ${TOOLS.fetch}`, bo ? 'found' : bp.status === 'found' ? 'none' : bp.status, bo ? `${bo.value} on the owner's profile` : bp.status === 'found' ? 'profile shows no address of the owner' : bp.detail, bp.profile?.url || null);
    if (grokEmails.length) t('owner_email', 'Grok bot (published page)', TOOLS.grok, 'found', `${grokEmails[0].value} cited on a page`, grokEmails[0].url);

    const cand = ownerEmailCandidates({ dm, people, emails: [...siteEmails, ...webEmails, ...grokEmails], domain });
    let statuses = {}; let method = null;
    const worth = rule ? worthOwner(cand.published) : null;
    if (worth?.ok && !cand.candidates.length) noteWorth(lender, { ...worth, ok: false, reason: 'no owner email to check' }, 'owner_email');
    if (cand.candidates.length) {
      const checkDomain = (cand.candidates[0].split('@')[1]) || domain;
      // Pattern guesses on a freemail domain make no sense.
      if (!cand.published && isFreemail(cand.candidates[0])) cand.candidates = [];
      else {
        // MillionVerifier credits only for good leads (src/paid/gate.js); others use the free SMTP probe when it works.
        const q = worth ? { good: worth.ok, reason: `can't be a good lead (${worth.reason})` } : leadQualityFor(lender, { all: runEnrichesAll() });
        if (!q.good && (rule || !opts.mv)) note(`MillionVerifier not used: ${q.reason}`);
        const v = await verifyCandidates(checkDomain, cand.published ? cand.candidates : cand.candidates.slice(0, 6), { mv: opts.mv, noMv: !q.good && (Boolean(rule) || !opts.mv), smtp: opts.smtp, controls: checkDomain === domain ? controls : [] });
        ({ statuses, method } = v);
        if (v.unreliable) { smtpUnreliable = true; note('mail server rejected addresses the lender publishes; SMTP rejections ignored'); }
      }
    }
    // Trail: the mailbox check.
    const checkLayer = method === 'millionverifier' ? 'MillionVerifier mailbox check' : 'SMTP mailbox check';
    const checkTool = method === 'millionverifier' ? TOOLS.millionverifier : TOOLS.smtp;
    const vals = Object.entries(statuses);
    if (!cand.candidates.length) t('owner_email', 'SMTP mailbox check', TOOLS.smtp, 'skipped', 'nothing to check');
    else if (!method) t('owner_email', 'SMTP mailbox check', TOOLS.smtp, 'skipped', worth && !worth.ok ? `not paid for: can't be a good lead (${worth.reason})` : (await canSmtp()) ? 'mail server gave no answer' : 'outbound port 25 closed on this host (or SMTP_VERIFY=false) and no MillionVerifier key');
    else if (cand.published) {
      const s = statuses[cand.published.value] || 'unknown';
      t('owner_email', checkLayer, checkTool, s === 'verified' ? 'confirmed' : s === 'invalid' ? 'rejected' : 'none',
        s === 'verified' ? `${cand.published.value}: mailbox exists` : s === 'invalid' ? `${cand.published.value}: mail server says this mailbox does not exist` : s === 'catch_all' ? 'domain accepts any address (catch-all): the published address is kept, its mailbox cannot be confirmed' : 'mail server gave no clear answer');
    } else {
      const ok = vals.find(([, s]) => s === 'verified');
      if (ok) t('owner_email', checkLayer, checkTool, 'confirmed', `${ok[0]}: mail server confirmed this mailbox exists (domain is not catch-all)`);
      else if (vals.some(([, s]) => s === 'catch_all')) t('owner_email', checkLayer, checkTool, 'rejected', 'catch-all domain, mailbox cannot be confirmed');
      else if (vals.length && vals.every(([, s]) => s === 'invalid')) t('owner_email', checkLayer, checkTool, 'rejected', `${vals.length} name patterns: no such mailbox`);
      else t('owner_email', checkLayer, checkTool, 'none', smtpUnreliable ? 'server rejects addresses the lender publishes; answers ignored' : 'mail server gave no clear answer');
    }
    const decided = decideOwnerEmail(cand, statuses, method);
    ownerEmail = decided.email;
    if (!cand.published && cand.candidates.length && !ownerEmail) {
      // Business leads never show a guessed address, not even as a rejected one.
      t('owner_email', 'Name patterns (first@, first.last@, ...)', TOOLS.rules, 'rejected', business ? 'pattern guesses are never used: not published and no mailbox confirmed' : `pattern guess - not published (${list(cand.candidates, 3)})`);
    }
    // A Grok-cited address that does not follow a name pattern still beats a pattern guess.
    if (prevOwner && /^grok/.test(prevOwner.source || '') && prevOwner.url && !grokEmails.length && grokSamePerson
      && (!ownerEmail || !/^published|^grok/.test(ownerEmail.source)) && ownerEmail?.status !== 'verified') {
      ownerEmail = prevOwner;
      t('owner_email', 'Grok bot (published page)', TOOLS.grok, 'found', `${prevOwner.value} kept from an earlier Grok check`, prevOwner.url);
    }
    if (decided.note) note(decided.note);
    if (!method && cand.candidates.length && !cand.published) note('owner email not verifiable (no MillionVerifier key, SMTP unavailable) — status guess');
    if (ownerEmail?.status === 'invalid') t('owner_email', 'Final answer', TOOLS.rules, 'none', `published ${ownerEmail.value} is rejected by the mail server, so it is not used`, ownerEmail.url);
    else if (ownerEmail) t('owner_email', 'Final answer', TOOLS.rules, ownerEmail.status === 'verified' ? 'confirmed' : 'found', `${ownerEmail.value} (${ownerEmail.source}, status ${ownerEmail.status})`, ownerEmail.url);
    else t('owner_email', 'Final answer', TOOLS.rules, 'none', decided.note || 'no address of the owner published anywhere we looked');
  } else t('owner_email', 'Final answer', TOOLS.rules, 'none', 'no decision maker, so no owner email');
  lender.contacts.owner.email = ownerEmail;

  // ---- business emails ----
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
  // Business emails: with a MillionVerifier key every unchecked address (up to 5) is checked there, one by one
  // (a catch-all answer marks the rest of that domain catch-all, no more credits). Without a key, addresses on the
  // lender domain get one free SMTP session when port 25 works. opts.verifyBusiness=false turns MillionVerifier off.
  // Daily schedule: only when the owner's email worked out, best address first, and one that exists is enough.
  if (rule && lender.paidFor?.ok) noteWorth(lender, canStillBeGood(lender, rule, 'business_email', { businessEmails: biz.emails.filter(usable).length }), 'business_email');
  const notWorth = Boolean(rule) && !lender.paidFor?.ok;
  const useMv = !notWorth && opts.verifyBusiness !== false && (Boolean(opts.mv) || Boolean(process.env.MILLIONVERIFIER_API_KEY));
  const unchecked = biz.emails.filter((e) => e.status === 'unknown' || e.status === 'seen' || !e.status);
  if (rule) unchecked.sort((a, b) => Number(Boolean(a.generic)) - Number(Boolean(b.generic)));
  const enough = () => Boolean(rule) && biz.emails.some((e) => ['verified', 'catch_all'].includes(e.status));
  if (notWorth && unchecked.length) t('business_email', 'MillionVerifier mailbox check', TOOLS.millionverifier, 'skipped', `not paid for: can't be a good lead (${lender.paidFor.reason})`);
  if (useMv && unchecked.length) {
    const mv = opts.mv || millionVerify;
    const catchAll = new Set();
    for (const e of unchecked.slice(0, 5)) {
      const d = String(e.value).split('@')[1] || '';
      if (catchAll.has(d) || (!opts.mv && (await knownCatchAll(d)))) { e.status = 'catch_all'; continue; }
      if (enough()) continue;
      e.status = await mv(e.value);
      if (e.status === 'catch_all') catchAll.add(d);
    }
    const by = (s) => unchecked.filter((e) => e.status === s).map((e) => e.value);
    t('business_email', 'MillionVerifier mailbox check', TOOLS.millionverifier, by('verified').length ? 'confirmed' : by('invalid').length ? 'rejected' : 'none',
      [by('verified').length && `mailbox exists: ${list(by('verified'))}`, by('catch_all').length && `catch-all domain: ${list(by('catch_all'))}`, by('invalid').length && `does not exist: ${list(by('invalid'))}`, by('unknown').length && `no clear answer: ${list(by('unknown'))}`].filter(Boolean).join('; ') || 'no clear answer');
  } else {
  const onDomain = biz.emails.filter((e) => domain && e.value.endsWith('@' + domain) && e.status === 'unknown');
  if (onDomain.length && (opts.smtp || (await canSmtp()))) {
    const statuses = await (opts.smtp || smtpVerify)(domain, onDomain.map((e) => e.value));
    // Every published address "invalid" = the server rejects everyone (or blocks us), not dead mailboxes.
    const allRejected = onDomain.every((e) => statuses[e.value] === 'invalid');
    if (allRejected || smtpUnreliable) {
      for (const e of onDomain) e.status = statuses[e.value] === 'invalid' ? 'unknown' : (statuses[e.value] || 'unknown');
      if (allRejected) note('mail server rejected every published address; statuses left unknown');
    } else for (const e of onDomain) e.status = statuses[e.value] || 'unknown';
    const by = (s) => onDomain.filter((e) => e.status === s).map((e) => e.value);
    t('business_email', 'SMTP mailbox check', TOOLS.smtp, by('verified').length ? 'confirmed' : 'none',
      [by('verified').length && `mailbox exists: ${list(by('verified'))}`, by('catch_all').length && `catch-all domain: ${list(by('catch_all'))}`, by('invalid').length && `rejected: ${list(by('invalid'))}`, allRejected && 'server rejects every address; answers ignored'].filter(Boolean).join('; ') || 'no clear answer');
  } else t('business_email', 'SMTP mailbox check', TOOLS.smtp, 'skipped', onDomain.length ? 'outbound port 25 closed on this host (or SMTP_VERIFY=false)' : 'no address on the lender domain to check');
  }
  if (biz.emails.length) { const v = biz.emails.find((e) => e.status === 'verified'); t('business_email', 'Final answer', TOOLS.rules, v ? 'confirmed' : 'found', list(biz.emails.map((e) => e.value)), (v || biz.emails[0]).url); }
  else t('business_email', 'Final answer', TOOLS.rules, 'none', 'no published business address found');

  // ---- owner phone ----
  if (dm) {
    const home = site.home ? collectSitePhones([site.home], country).map((p) => p.e164) : [];
    const notMain = (p) => Boolean(p) && !mainLines.has(p.e164) && !home.includes(p.e164);
    const teamPages = [...(site.team || []), ...(site.contact || [])];
    if (author) teamPages.push(author);
    let phone = ownerPhoneFromPages(teamPages, dm, people, home, country);
    if (phone) phone.confidence = 'confirmed';
    if (pages.length) t('owner_phone', `Owner card on the ${siteWord.toLowerCase()} team/contact pages`, TOOLS.fetch, phone ? 'found' : 'none', phone ? `${phone.value} next to ${dm.name}` : `no number next to ${dm.name} other than the main line`, phone?.url || teamPages[0]?.url || siteUrl);
    if (pages.length) {
      if (phone) t('owner_phone', smLayer, TOOLS.fetch, 'skipped', 'owner phone already found');
      else {
        const p = extra.pages.length ? ownerPhoneFromPages(extra.pages, dm, people, [...home, ...mainLines], country) : null;
        if (p) phone = { ...p, source: 'website', confidence: 'confirmed' };
        t('owner_phone', smLayer, TOOLS.fetch, smResult(p), p ? `${p.value} next to ${dm.name}` : extra.detail || 'nothing found', p?.url || null);
      }
    }
    if (!phone) {
      const cards = [...vcardLinks(teamPages), ...(extra.vcards || [])].slice(0, 4);
      let found = false;
      for (const url of cards) {
        const r = await (opts.fetch || cachedFetch)(url, { ns: 'lender-vcard', minIntervalMs: 800, offline: opts.offline });
        if (r.status !== 200) continue;
        const card = parseVcard(r.body, country);
        if (card.name && sameFullName(card.name, dm.name) && card.phones.length) {
          const best = card.phones.find((p) => p.kind === 'cell') || card.phones.find((p) => !home.includes(p.e164));
          if (best) { phone = { value: best.value, e164: best.e164, type: best.type, source: 'website-vcard', url, confidence: 'confirmed' }; found = true; break; }
        }
      }
      t('owner_phone', `vCard on the ${siteWord.toLowerCase()} site`, TOOLS.fetch, found ? 'found' : cards.length ? 'none' : 'skipped', found ? phone.value : cards.length ? `${cards.length} vCard(s), none for ${dm.name}` : 'no vCard linked', found ? phone.url : null);
    }
    const nmlsPerson = (lender.nmls?.people || []).find((p) => p.phone && sameFullName(p.name, dm.name));
    if (!phone && nmlsPerson) { const x = toPhone(nmlsPerson.phone); if (x) phone = { ...x, source: 'nmls', url: nmlsPerson.url || lender.nmls.url || null, confidence: 'confirmed' }; }
    if (!us) t('owner_phone', 'NMLS record', TOOLS.rules, 'skipped', usOnly);
    else t('owner_phone', 'NMLS record', TOOLS.rules, phone?.source === 'nmls' ? 'found' : lender.nmls ? 'none' : 'skipped', phone?.source === 'nmls' ? phone.value : lender.nmls ? `no phone listed for ${dm.name}` : 'no NMLS record for this lender', phone?.source === 'nmls' ? phone.url : null);
    // The owner's own BiggerPockets profile: a number on it that is not the company's main line.
    const bpPhones = bp.profile?.phones || [];
    const bpOwn = bpPhones.filter(notMain);
    if (!phone && bpOwn.length === 1) phone = { ...bpOwn[0], source: 'biggerpockets_profile', url: bp.profile.url, confidence: 'confirmed' };
    const bpFound = phone?.source === 'biggerpockets_profile';
    t('owner_phone', 'BiggerPockets profile', `${TOOLS.search} + ${TOOLS.fetch}`,
      bpFound ? 'found' : bp.status !== 'found' ? bp.status : bpPhones.length ? 'rejected' : 'none',
      bpFound ? `${phone.value} on ${dm.name}'s own profile` : bp.status !== 'found' ? bp.detail : bpOwn.length > 1 ? `${bpOwn.length} numbers on the profile, cannot tell which is the owner's` : bpOwn.length ? 'owner phone already found' : bpPhones.length ? `${list(bpPhones.map((p) => p.value))}: the company's main line` : 'profile shows no phone',
      bp.profile?.url || null);
    // A number printed right next to the owner's name in a search result or a page it led to
    // (press release "contact John Doe at ...").
    if (!phone) {
      for (const h of lender.mentions?.hits || []) {
        if (!sameFullName(h.name, dm.name)) continue;
        const x = phoneNearName(h.quote, dm.name, 45, country);
        if (notMain(x)) { phone = { ...x, source: 'search_mention', url: h.url, confidence: 'likely' }; break; }
      }
      if (!phone && notMain(domainSearch.phone)) phone = { ...domainSearch.phone, source: 'search_mention', confidence: 'likely' };
    }
    const smFound = phone?.source === 'search_mention';
    t('owner_phone', 'Web pages naming the owner (search results)', TOOLS.search, smFound ? 'found' : lender.mentions || ['ok', 'none'].includes(domainSearch.status) ? 'none' : 'skipped',
      smFound ? `${phone.value} printed next to ${dm.name}` : lender.mentions || ['ok', 'none'].includes(domainSearch.status) ? 'no number next to the owner\'s name' : 'no web search results', smFound ? phone.url : null);
    // The AAPL listing's number, filled in by the member: the owner's line only when the member is the decision
    // maker and it is not the company's main / toll-free line.
    if (!phone && aaplPhone && aapl.member && sameFullName(aapl.member, dm.name) && !mainLines.has(aaplPhone.e164) && aaplPhone.type !== 'toll_free') {
      phone = { ...aaplPhone, source: 'aapl_listing', url: aapl.url, confidence: 'likely' };
    }
    const apFound = phone?.source === 'aapl_listing';
    if (!us) t('owner_phone', 'AAPL member directory', TOOLS.fetch, 'skipped', usOnly);
    else t('owner_phone', 'AAPL member directory', TOOLS.fetch, apFound ? 'found' : aaplPhone ? (phone ? 'skipped' : 'rejected') : 'none',
      apFound ? `${phone.value} on ${dm.name}'s member listing` : aaplPhone ? (phone ? 'owner phone already found' : aapl.member && !sameFullName(aapl.member, dm.name) ? `listing belongs to ${aapl.member}` : 'listing number is the main or toll-free line') : 'no AAPL listing phone', aapl?.url || null);
    // A WhatsApp number in the owner's own card on the lender site is the owner's direct (mobile) line.
    const prevWa = lender.contacts.owner.whatsapp;
    const keepWa = prevWa?.e164 && prevWa.url && (!prevWa.who || sameFullName(prevWa.who, dm.name)) && (!/^grok/.test(prevWa.source || '') || grokSamePerson);
    lender.contacts.owner.whatsapp = wa.owner || (keepWa ? prevWa : null);
    const ow = lender.contacts.owner.whatsapp;
    t('owner_phone', `WhatsApp link in the owner's card on the ${siteWord.toLowerCase()} site`, TOOLS.fetch, wa.owner ? 'found' : ow ? 'found' : pages.length ? 'none' : 'skipped',
      wa.owner ? `WhatsApp ${wa.owner.value} next to ${dm.name}` : ow ? `WhatsApp ${ow.value} kept from an earlier check (${ow.source})` : pages.length ? `no WhatsApp number next to ${dm.name}` : 'website not loaded', ow?.url || null);
    if (!phone && wa.owner && notMain(toPhone(wa.owner.e164, country))) {
      phone = { ...toPhone(wa.owner.e164, country), type: 'mobile', source: 'website-whatsapp', url: wa.owner.url, confidence: 'confirmed' };
    }
    const prev = lender.contacts.owner.phone;
    if (!phone && prev && /^grok/.test(prev.source || '') && grokSamePerson) { phone = prev; t('owner_phone', 'Grok bot (published page)', TOOLS.grok, 'found', `${prev.value} kept from an earlier Grok check`, prev.url); }
    lender.contacts.owner.phone = phone ? { value: phone.value, e164: phone.e164, type: phone.type, source: phone.source, url: phone.url, confidence: phone.confidence || 'likely' } : null;
    const op = lender.contacts.owner.phone;
    if (op) t('owner_phone', 'Final answer', TOOLS.rules, 'found', `${op.value} (${op.source}, ${op.confidence === 'confirmed' ? 'printed with the owner\'s name' : 'likely: one search source'})`, op.url);
    else t('owner_phone', 'Final answer', TOOLS.rules, 'none', `no number published for ${dm.name} apart from the company's main line`);
  } else t('owner_phone', 'Final answer', TOOLS.rules, 'none', 'no decision maker, so no owner phone');

  // ---- LinkedIn + socials ----
  const soc = collectSocials(pages);
  for (const [k, v] of Object.entries(soc.socials)) if (v && !lender.socials[k]) lender.socials[k] = v;
  const socFound = Object.entries(soc.socials).filter(([, v]) => v);
  if (pages.length) t('socials', siteLayer, TOOLS.fetch, socFound.length ? 'found' : 'none', socFound.length ? socFound.map(([k]) => k).join(', ') : 'no social profile linked from the site', siteUrl);
  const allSoc = Object.entries(lender.socials).filter(([, v]) => v);
  t('socials', 'Final answer', TOOLS.rules, allSoc.length ? 'found' : 'none', allSoc.length ? allSoc.map(([k, v]) => `${k}: ${v}`).join(' | ') : 'no social profiles found');
  if (soc.linkedinCompany) lender.linkedin.company = { url: soc.linkedinCompany, confidence: 'confirmed', source: 'website' };
  if (pages.length) t('company_linkedin', siteLayer, TOOLS.fetch, soc.linkedinCompany ? 'found' : 'none', soc.linkedinCompany || 'no LinkedIn company page linked from the site', siteUrl);
  const lc = lender.linkedin.company;
  t('company_linkedin', 'Final answer', TOOLS.rules, lc?.url ? (lc.confidence === 'confirmed' ? 'confirmed' : 'found') : 'none', lc?.url ? `${lc.url} (${lc.source || 'earlier stage'}, ${lc.confidence})` : 'no company LinkedIn page found', lc?.url || null);
  if (dm) {
    if (lender.linkedin.owner?.confidence !== 'confirmed') {
      const { first, last } = nameParts(dm.name);
      const mine = soc.linkedinPeople.filter((u) => { const s = normToken(u.split('/in/')[1] || ''); return s.includes(normToken(first)) && s.includes(normToken(last)); });
      if (mine.length === 1) lender.linkedin.owner = { url: mine[0], confidence: 'confirmed', source: 'website' };
      else if (author?.linkedin) lender.linkedin.owner = { url: author.linkedin, confidence: 'confirmed', source: 'website-author' };
      const own = lender.linkedin.owner?.source?.startsWith('website');
      if (pages.length) t('owner_linkedin', `Profile linked from the ${siteWord.toLowerCase()} site`, TOOLS.fetch, own ? 'found' : mine.length > 1 ? 'rejected' : 'none',
        own ? lender.linkedin.owner.url : mine.length > 1 ? `${mine.length} profiles with the owner's name linked, cannot tell which` : 'site links no LinkedIn profile of the owner', own ? lender.linkedin.owner.url : siteUrl);
    } else t('owner_linkedin', `Profile linked from the ${siteWord.toLowerCase()} site`, TOOLS.fetch, 'skipped', 'already confirmed by an earlier stage');
    const lo = lender.linkedin.owner;
    t('owner_linkedin', 'Final answer', TOOLS.rules, lo?.url ? (lo.confidence === 'confirmed' ? 'confirmed' : 'found') : 'none', lo?.url ? `${lo.url} (${lo.source || 'earlier stage'}, ${lo.confidence})` : 'no LinkedIn profile of the owner found', lo?.url || null);
  }

  lender.stages = lender.stages || {};
  lender.stages.contacts = new Date().toISOString();
  applyResearch(lender);
  return lender;
}
