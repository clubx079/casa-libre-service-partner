// "Research completeness" of one lead: how much of what Nick needs is filled and how well it is backed.
// researchCompleteness(lender) -> { score 0-100, missing: [label], have: [label], checks: { key: points } }
// applyResearch(lender) stores it as lender.research (with checkedAt) and returns it.
// Pure function of the record; no network. Points per item (max 100):
//   owner name (leadership title) 17 | 2nd independent source 10 | 3rd independent source 6
//   owner email: verified 16, published (own site / web / Grok page) 11, catch-all guess 4, pattern guess 2
//   owner phone: confirmed 12, likely 7 | owner LinkedIn: confirmed 10, likely 6 | owner X/Instagram 3
//   company LinkedIn: confirmed 5, likely 3 | business phone 5 | business email 3 | company socials 3
//   Google Ads checked 3 | traffic known 3 | Google profile checked 2 | Grok second opinion 2

// Same independence families as people/index.js familyOf() and schema.js sourceFamily().
function family(source) {
  const s = String(source || '');
  if (/^(website|site|own_site|homepage|about|team|contact|jsonld|schema)/i.test(s)) return 'website';
  if (/^(state_register|sunbiz|opencorporates|sos|secretary)/i.test(s)) return 'register';
  if (/^(sec|form_?d|edgar)/i.test(s)) return 'sec';
  if (/^(linkedin|search|ddgs|serper|brave|bing|yahoo|duckduckgo)/i.test(s)) return 'search';
  if (/^nmls/i.test(s)) return 'nmls';
  if (/^grok/i.test(s)) return 'grok';
  if (/^aapl/i.test(s)) return 'aapl';
  return s.toLowerCase() || 'unknown';
}

/** Independent source families behind the decision maker. */
export function ownerFamilies(lender) {
  return [...new Set((lender.decisionMaker?.sources || []).map((s) => family(s.source)))];
}

const SOCIAL_KEYS = ['instagram', 'facebook', 'x', 'youtube', 'tiktok'];

export const RESEARCH_MAX = 100;

/**
 * Score how completely a lender is researched. Pure; safe on partial records.
 * Returns { score, missing, have, checks, families }
 */
export function researchCompleteness(lender = {}) {
  const checks = {}; const missing = []; const have = [];
  const add = (key, pts, label, ok, missLabel = label) => {
    checks[key] = ok ? pts : 0;
    if (ok) have.push(label); else if (missLabel) missing.push(missLabel);
  };
  const dm = lender.decisionMaker;
  const fams = ownerFamilies(lender);
  add('ownerName', 17, 'owner name', Boolean(dm?.name));
  add('ownerSecondSource', 10, 'owner confirmed by a 2nd source', Boolean(dm?.name) && fams.length >= 2);
  add('ownerThirdSource', 6, 'owner confirmed by a 3rd source', Boolean(dm?.name) && fams.length >= 3);

  const email = lender.contacts?.owner?.email;
  const published = email && /^(published|grok_published)/.test(email.source || '') && email.status !== 'invalid';
  let ep = 0; let eLabel = null;
  if (email?.status === 'verified') { ep = 16; eLabel = 'owner email (verified)'; }
  else if (published) { ep = 11; eLabel = `owner email (published, ${email.status})`; }
  else if (email?.status === 'catch_all' || email?.status === 'risky') { ep = 4; eLabel = 'owner email (catch-all guess)'; }
  else if (email && email.status !== 'invalid') { ep = 2; eLabel = `owner email (${email.status})`; }
  checks.ownerEmail = ep;
  if (eLabel) have.push(eLabel);
  if (ep < 16) missing.push(ep ? 'owner email verified' : 'owner email');

  const phone = lender.contacts?.owner?.phone;
  const pConf = phone ? (phone.confidence || (/^(website|nmls)/.test(phone.source || '') ? 'confirmed' : 'likely')) : null;
  checks.ownerPhone = pConf === 'confirmed' ? 12 : pConf ? 7 : 0;
  if (phone) have.push(`owner phone (${pConf})`);
  if (pConf !== 'confirmed') missing.push(phone ? 'owner phone confirmed' : 'owner phone');

  const li = lender.linkedin?.owner;
  checks.ownerLinkedin = li?.confidence === 'confirmed' ? 10 : li?.url ? 6 : 0;
  if (li?.url) have.push(`owner LinkedIn (${li.confidence || 'likely'})`);
  if (li?.confidence !== 'confirmed') missing.push(li?.url ? 'owner LinkedIn confirmed' : 'owner LinkedIn');

  const os = lender.ownerSocials || {};
  add('ownerSocials', 3, 'owner X/Instagram', Boolean(os.x || os.instagram || os.facebook));

  const co = lender.linkedin?.company;
  checks.companyLinkedin = co?.confidence === 'confirmed' ? 5 : co?.url ? 3 : 0;
  if (co?.url) have.push(`company LinkedIn (${co.confidence || 'likely'})`); else missing.push('company LinkedIn');

  const biz = lender.contacts?.business || {};
  add('businessPhone', 5, 'business phone', (biz.phones || []).length > 0);
  add('businessEmail', 3, 'business email', (biz.emails || []).some((e) => e.status !== 'invalid'));
  add('socials', 3, 'company socials', SOCIAL_KEYS.some((k) => lender.socials?.[k]));

  const sig = lender.signals || {};
  add('googleAds', 3, 'Google Ads checked', sig.googleAds?.running === true || sig.googleAds?.running === false);
  add('traffic', 3, 'traffic', Boolean(sig.traffic?.tier || sig.traffic?.grokEstimate?.monthlyVisits3mAvg != null));
  add('googleProfile', 2, 'Google profile checked', Boolean(sig.gbp || sig.gbpChecked));
  add('grok', 2, 'Grok second opinion', Boolean(lender.grok?.checkedAt));

  const score = Math.max(0, Math.min(RESEARCH_MAX, Object.values(checks).reduce((a, b) => a + b, 0)));
  return { score, missing, have, checks, families: fams };
}

/** Compute and store lender.research = { score, missing, have, checks, families, checkedAt }. */
export function applyResearch(lender, now = new Date().toISOString()) {
  const r = researchCompleteness(lender);
  lender.research = { ...r, checkedAt: now };
  return lender.research;
}
