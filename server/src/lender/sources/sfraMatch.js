// Activity for lenders found elsewhere (AAPL, BiggerPockets, FlipperForce, privatelenderlink members):
// SFR Analytics publishes one profile per lender of record (/lenders/sitemap.xml, ~1,800 profiles) with
// the RECORDED loans of the last 12 months. We look a lender up by the slug of its name (exact name
// variants only), fetch that one profile (cached) and keep it only when the names agree.
// robots.txt allows /lenders (checked by the fetcher).
import { normCompany } from '../schema.js';
import { SFRA_BASE, parseSfraSitemap, parseSfraProfile } from './sfranalytics.js';

const SOURCE = 'sfranalytics';
const SUFFIXES = ['', 'llc', 'inc', 'corp', 'corporation', 'lp', 'co', 'company', 'group', 'group llc'];
// Words SFR Analytics drops from brand names ("Easy Street Capital" is listed as "easy-street").
const BRAND_TAIL = /\s+(capital|lending|funding|financial|finance|loans|group|partners|investments?)$/;

/** "Casa Finance Group, LLC" -> "casa-finance-group-llc" (SFR Analytics profile slug style). */
export function sfraSlug(name) {
  return String(name || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ').replace(/['’.]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * Slugs to try for a company, most exact first: [{ slug, exact }]. `exact` = the full name (plus a legal
 * suffix); the brand-tail variant ("easy street capital" -> "easy-street") is not exact and needs a state check.
 */
export function slugCandidates(names) {
  const out = [];
  const add = (s, exact) => { if (s && s.length >= 4 && !out.some((x) => x.slug === s)) out.push({ slug: s, exact }); };
  for (const name of names.filter(Boolean)) {
    add(sfraSlug(name), true);
    const core = normCompany(String(name).replace(/\(.*?\)/g, ' ')).replace(/^the /, '');
    if (!core) continue;
    for (const suf of SUFFIXES) add(sfraSlug(`${core} ${suf}`), true);
    const brand = core.replace(BRAND_TAIL, '');
    // Only distinctive brands (two words or 7+ letters): "summit" alone is many companies.
    if (brand !== core && (brand.includes(' ') || brand.length >= 7)) add(sfraSlug(brand), false);
  }
  return out;
}

/** Map of profile slug -> profile URL from the lender sitemap XML. */
export function buildSfraIndex(xml) {
  const idx = new Map();
  for (const u of parseSfraSitemap(xml).profiles) idx.set(u.replace(/\/+$/, '').split('/').pop(), u);
  return idx;
}

/** The profile's name and the lender's names agree (same normalized name, or one is the other plus generic words). */
export function namesAgree(profileName, names) {
  const p = normCompany(profileName).replace(BRAND_TAIL, '');
  return names.filter(Boolean).some((n) => {
    const k = normCompany(String(n).replace(/\(.*?\)/g, ' ')).replace(/^the /, '');
    return k && (k === normCompany(profileName) || k.replace(BRAND_TAIL, '') === p);
  });
}

/** Lender states we know (HQ, region, top states) for the brand-tail check. */
const lenderStates = (l) => new Set([l.hq?.state, l.discovery?.regionState, ...(l.discovery?.topStates || []),
  ...(l.activity?.byRegion || []).map((r) => r.state)].filter(Boolean));

/** Raw discovery entry (same shape as discoverSfra yields) from a parsed profile. */
export function profileEntry(prof, url) {
  const detail = [
    prof.loans12 != null ? `${prof.loans12} loans (12 mo) nationally` : null,
    prof.statesActive != null ? `active in ${prof.statesActive} states` : null,
    prof.topStates.length ? `top states ${prof.topStates.join('/')}` : null,
    prof.markets[0] ? `largest market ${prof.markets[0].name}` : null,
  ].filter(Boolean).join(', ');
  return {
    company: prof.name,
    sourceProfileUrl: url,
    sfraType: prof.sfraType,
    discoveredFrom: { source: SOURCE, url, detail: `profile matched by name; ${detail}`.slice(0, 200) },
    activity: prof.loans12 != null ? { loans: prof.loans12, period: '12 months', source: SOURCE, url, scope: 'national', volume: prof.volume12 || null } : null,
    size: { statesActive: prof.statesActive, loans12National: prof.loans12, borrowersAll: prof.borrowersAll },
    topStates: prof.topStates,
    products: /hard money/i.test(prof.sfraType || '') ? ['hard_money'] : [],
  };
}

/**
 * createSfraMatcher({ fetcher, log }) -> { match(lender) -> { entry, url, method } | { rejected, url } | null, ready() }
 * The sitemap is loaded once (cached on disk by the fetcher). match() fetches at most one profile.
 */
export function createSfraMatcher({ fetcher, log }) {
  let indexP = null;
  const index = () => (indexP ||= fetcher.get(`${SFRA_BASE}/lenders/sitemap.xml`)
    .then((r) => (r?.html ? buildSfraIndex(r.html) : null))
    .catch(() => null)
    .then((idx) => { if (!idx?.size) log?.('sfranalytics: lender sitemap unavailable, no profile matching'); return idx; }));

  async function match(lender) {
    const idx = await index();
    if (!idx?.size) return { unavailable: true };
    const names = [lender.company, ...(lender.discovery?.aliases || [])];
    const cand = slugCandidates(names).find((c) => idx.has(c.slug));
    if (!cand) return null;
    const url = idx.get(cand.slug);
    const page = await fetcher.get(url);
    if (!page) return { failed: true, url };
    const prof = parseSfraProfile(page.html, url);
    if (!prof.name || prof.loans12 == null) return { rejected: 'profile has no 12-month loan count', url };
    if (!namesAgree(prof.name, names)) return { rejected: `profile name "${prof.name}" differs`, url };
    if (!cand.exact) {
      const st = lenderStates(lender);
      if (!prof.topStates.some((s) => st.has(s))) return { rejected: `brand-name match "${prof.name}" but its top states (${prof.topStates.join('/') || 'none'}) are not the lender's`, url };
    }
    return { entry: profileEntry(prof, url), url, method: cand.exact ? 'exact name' : 'brand name + state' };
  }
  return { match, ready: index };
}
