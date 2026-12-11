// Big / national lenders, banks and credit unions that the lead list must drop.
// applyBlocklist(lender) sets lender.blocked ('big_lender' | 'bank' | 'credit_union' | 'not_lender' | 'excluded' |
// 'lender_board' | 'excluded_area') with a note.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normCompany, rootDomainOf } from './schema.js';
import { trace, TOOLS } from './trace.js';

// ---------- exclusions: our client, our own sites, the Lender Board and its area ----------

// Never a lead: our client and our own sites (report §2 step 1). Names compare like BIG_LENDERS (normalized,
// generic words may trail). Only domains we know for sure are listed; the client is matched by name.
export const EXCLUDED = [
  { names: ['united lending'], domains: [], why: 'our client (United Lending)' },
  { names: ['fund your deal', 'fundyourdeal'], domains: ['fundyourdeal.org'], why: 'our own site (Fund Your Deal)' },
  { names: ['goldstein lending'], domains: ['goldsteinlending.com'], why: 'our own site (Goldstein Lending)' },
];

const EXCLUDED_TAIL = /^(capital|lending|lender|lenders|loans?|financial|finance|funding|mortgage|partners|group|services|company|holdings|us|usa|llc|inc)( |$)/;

/** Matching EXCLUDED entry for a name / domain, else null. */
export function excludedMatch(name, domain) {
  const d = rootDomainOf(domain);
  const n = normCompany(name);
  for (const e of EXCLUDED) {
    if (d && e.domains.includes(d)) return e;
    for (const alias of e.names.map(normCompany)) {
      if (!n) continue;
      if (n === alias) return e;
      if (!n.startsWith(alias + ' ')) continue;
      let rest = n.slice(alias.length + 1);
      while (rest && EXCLUDED_TAIL.test(rest)) rest = rest.replace(EXCLUDED_TAIL, '').trim();
      if (!rest) return e;
    }
  }
  return null;
}

// Miami-Dade County: the existing Lender Board already covers lenders headquartered there (report §2 step 1).
export const MIAMI_DADE_CITIES = new Set([
  'miami', 'miami beach', 'north miami', 'north miami beach', 'south miami', 'west miami', 'miami gardens', 'miami lakes', 'miami shores',
  'miami springs', 'hialeah', 'hialeah gardens', 'homestead', 'florida city', 'coral gables', 'doral', 'aventura', 'cutler bay', 'palmetto bay',
  'pinecrest', 'sunny isles beach', 'sunny isles', 'key biscayne', 'sweetwater', 'opa-locka', 'opa locka', 'surfside', 'bal harbour',
  'bay harbor islands', 'north bay village', 'el portal', 'biscayne park', 'medley', 'virginia gardens', 'golden beach', 'indian creek',
  'kendall', 'west kendall', 'the hammocks', 'kendale lakes', 'tamiami', 'westchester', 'fontainebleau', 'olympia heights', 'richmond west',
  'three lakes', 'country club', 'brownsville', 'gladeview', 'ojus', 'ives estates', 'leisure city', 'naranja', 'princeton', 'goulds',
  'richmond heights', 'palmetto estates', 'south miami heights', 'kendall west', 'sunset', 'glenvar heights', 'coral terrace', 'university park',
  'fisher island', 'west little river', 'pinewood', 'golden glades', 'scott lake', 'westwood lakes', 'redland', 'coconut grove', 'little havana',
]);

/** Miami-Dade ZIP: 33010-33018, 33030-33035, 33039, 33054-33056, 33090, 33092, 33101-33299. */
export function isMiamiDadeZip(zip) {
  const z = Number(String(zip || '').slice(0, 5));
  if (!Number.isInteger(z) || String(zip || '').length < 5) return false;
  return (z >= 33010 && z <= 33018) || (z >= 33030 && z <= 33035) || z === 33039 || (z >= 33054 && z <= 33056) || z === 33090 || z === 33092 || (z >= 33101 && z <= 33299);
}

/** "HQ in Miami-Dade (city / ZIP)" reason when a Florida HQ sits in Miami-Dade County, else null. */
export function miamiDadeHq(hq) {
  if (!hq) return null;
  const addr = String(hq.address || '');
  const flAddr = /,\s*(FL|Florida)\s+\d{5}/i.test(addr);
  if (hq.state !== 'FL' && !(hq.state == null && flAddr)) return null;
  const zip = hq.zip || (addr.match(/\b(\d{5})(?:-\d{4})?\s*(?:,?\s*(?:USA|United States))?\s*$/i) || [])[1];
  if (zip && isMiamiDadeZip(zip)) return `HQ ZIP ${zip} is in Miami-Dade`;
  const city = String(hq.city || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (city && MIAMI_DADE_CITIES.has(city)) return `HQ city ${hq.city} is in Miami-Dade`;
  return null;
}

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const LENDER_BOARD_FILE = path.join(serverRoot, 'data', 'lender_board_keys.json');
const lbCache = new Map(); // file -> { mtimeMs, keys }
const phoneKey = (p) => { const d = String(p || '').replace(/\D/g, ''); const t = d.length === 11 && d[0] === '1' ? d.slice(1) : d; return t.length === 10 ? t : null; };

/**
 * Lender Board export (domains + phones): { domains: Set, phones: Set, file } or null when the file is absent.
 * File format: {"domains": ["acme.com", ...], "phones": ["3055551234", ...]}. Path: env LENDER_BOARD_KEYS or
 * server/data/lender_board_keys.json. Re-read when the file changes.
 */
export function loadLenderBoardKeys(file = process.env.LENDER_BOARD_KEYS || LENDER_BOARD_FILE) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const hit = lbCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.keys;
  let keys = null;
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    keys = {
      file,
      domains: new Set((j.domains || []).map((d) => rootDomainOf(String(d).includes('://') ? d : `http://${d}`)).filter(Boolean)),
      phones: new Set((j.phones || []).map(phoneKey).filter(Boolean)),
    };
  } catch (e) { keys = { file, domains: new Set(), phones: new Set(), error: e.message }; }
  lbCache.set(file, { mtimeMs: st.mtimeMs, keys });
  return keys;
}

/** Every phone number on a lender record (business, owner, website). */
function lenderPhones(l) {
  const c = l.contacts || {};
  const vals = [
    ...(c.business?.phones || []).flatMap((p) => [p?.e164, p?.value]),
    c.owner?.phone?.e164, c.owner?.phone?.value, typeof c.owner?.phone === 'string' ? c.owner.phone : null,
    ...(l.signals?.site?.phones || []).map((p) => (typeof p === 'string' ? p : p?.e164 || p?.value)),
  ];
  return [...new Set(vals.map(phoneKey).filter(Boolean))];
}

/** { by: 'domain' | 'phone', value } when the lender is on the Lender Board export, else null. */
export function lenderBoardMatch(lender, keys = loadLenderBoardKeys()) {
  if (!keys) return null;
  const d = rootDomainOf(lender.domain || lender.website);
  if (d && keys.domains.has(d)) return { by: 'domain', value: d };
  const p = lenderPhones(lender).find((x) => keys.phones.has(x));
  return p ? { by: 'phone', value: p } : null;
}

// National private / DSCR / fix-and-flip / non-QM lenders, retail mortgage giants and aggregators.
// names: compared after normCompany() (lowercase, no punctuation, no LLC/Inc/Group); a lender matches
// when its normalized name equals an alias or starts with it followed by a generic word.
export const BIG_LENDERS = [
  // Business-purpose / private money nationals (Roland's examples first)
  { names: ['kiavi', 'lendinghome', 'lending home'], domains: ['kiavi.com', 'lendinghome.com'] },
  { names: ['velocity mortgage capital', 'velocity commercial capital', 'velocity financial'], domains: ['velocitymortgage.com', 'velocityfinancial.com'] },
  { names: ['anchor loans'], domains: ['anchorloans.com'] },
  { names: ['rcn capital'], domains: ['rcncapital.com'] },
  { names: ['lima one', 'lima one capital'], domains: ['limaone.com'] },
  { names: ['corevest', 'corevest finance', 'corevest american finance'], domains: ['corevestfinance.com'] },
  { names: ['green box', 'greenbox', 'green box loans', 'greenbox loans'], domains: ['greenboxloans.com'] },
  { names: ['visio lending', 'visio'], domains: ['visiolending.com'] },
  { names: ['lendingone', 'lending one'], domains: ['lendingone.com'] },
  { names: ['easy street capital', 'easy street'], domains: ['easystreetcap.com'] },
  { names: ['renovo financial', 'renovo'], domains: ['renovofinancial.com'] },
  { names: ['rbi private lending', 'rbi mortgages'], domains: ['rbilending.com', 'rbiprivatelending.com'] },
  { names: ['alto capital', 'equity lending solutions'], domains: ['altocapital.com'] },
  { names: ['212 loans'], domains: ['212loans.com'] },
  { names: ['roc capital', 'roc360', 'roc capital roc360'], domains: ['roc360.com', 'roccapital.com'] },
  { names: ['park place finance'], domains: ['parkplacefinance.com'] },
  { names: ['rain city capital', 'rain city'], domains: ['raincitycapital.com'] },
  { names: ['builders capital'], domains: ['builderscapital.com'] },
  { names: ['lendz financial', 'lendz'], domains: ['lendzfinancial.com'] },
  { names: ['american heritage lending'], domains: ['americanheritagelending.com'] },
  { names: ['cv3 financial services', 'cv3', 'cv3 financial'], domains: ['cv3financial.com'] },
  { names: ['oaktree funding', 'oaktree funding corporation', 'oaktree funding corp'], domains: ['oaktreefunding.com'] },
  { names: ['constructive capital', 'constructive loans'], domains: ['constructiveloans.com', 'constructivecapital.com'] },
  { names: ['genesis capital'], domains: ['genesiscapital.com'] },
  { names: ['dominion financial services', 'dominion financial'], domains: ['dominionfinancialservices.com'] },
  { names: ['vontive'], domains: ['vontive.com'] },
  { names: ['verus residential loanco', 'verus mortgage capital', 'verus'], domains: ['verusmc.com'] },
  { names: ['foundation mortgage'], domains: ['foundationmortgage.com'] },
  { names: ['groundfloor', 'groundfloor lending', 'groundfloor finance'], domains: ['groundfloor.com', 'groundfloor.us'] },
  { names: ['new silver'], domains: ['newsilver.com'] },
  { names: ['civic financial services', 'civic financial'], domains: ['civicfs.com'] },
  { names: ['temple view capital'], domains: ['templeviewcap.com'] },
  { names: ['sachem capital'], domains: ['sachemcapitalcorp.com'] },
  { names: ['broadmark', 'broadmark realty capital'], domains: ['broadmark.com'] },
  { names: ['upright', 'fund that flip', 'upright lending'], domains: ['upright.us', 'fundthatflip.com'] },
  { names: ['patch of land'], domains: ['patchofland.com'] },
  { names: ['arixa capital', 'arixa'], domains: ['arixacapital.com'] },
  { names: ['churchill real estate', 'churchill funding', 'churchill mortgage'], domains: ['churchillfinance.com'] },
  { names: ['toorak capital', 'toorak capital partners'], domains: ['toorakcapital.com'] },
  { names: ['archwest capital', 'archwest'], domains: ['archwestcapital.com'] },
  { names: ['socotra capital'], domains: ['socotracapital.com'] },
  { names: ['i fund cities', 'ifund cities'], domains: ['ifundcities.com'] },
  { names: ['asset based lending', 'abl'], domains: ['abl.com'] },
  { names: ['conventus'], domains: ['conventuslending.com'] },
  { names: ['casa lending'], domains: ['casalending.com'] },
  { names: ['center street lending'], domains: ['centerstreetlending.com'] },
  { names: ['crebrid'], domains: ['crebrid.com'] },
  { names: ['capital fund 1', 'capital fund i'], domains: ['capitalfund1.com'] },
  { names: ['flipco financial', 'flipco'], domains: ['flipcofinancial.com'] },
  { names: ['mofin lending', 'mofin'], domains: ['mofin.com'] },
  { names: ['dunmor'], domains: ['dunmor.com'] },
  { names: ['certain lending'], domains: ['certainlending.com'] },
  { names: ['kennedy funding'], domains: ['kennedyfunding.com'] },
  { names: ['backflip'], domains: ['backflip.com'] },
  { names: ['housemax', 'housemax funding'], domains: ['housemaxfunding.com'] },
  { names: ['longhorn investments'], domains: ['longhorninvestments.com'] },
  { names: ['eastview investment partners', 'eastview'], domains: ['eastviewinvest.com'] },
  { names: ['jwb real estate capital'], domains: ['jwbcapital.com'] },
  { names: ['capitaledge funding'], domains: ['capitaledgefunding.com'] },
  { names: ['logan finance'], domains: ['loganfinance.com'] },
  { names: ['dlp lending', 'dlp lending fund', 'dlp capital', 'dlp real estate capital'], domains: ['dlpcapital.com', 'dlplending.com'] },
  // Non-QM / DSCR wholesale and retail mortgage giants
  { names: ['angel oak', 'angel oak mortgage', 'angel oak mortgage solutions'], domains: ['angeloakms.com'] },
  { names: ['deephaven', 'deephaven mortgage'], domains: ['deephavenmortgage.com'] },
  { names: ['acra lending'], domains: ['acralending.com'] },
  { names: ['nqm funding'], domains: ['nqmf.com'] },
  { names: ['homexpress mortgage', 'homexpress'], domains: ['homexpressmortgage.com'] },
  { names: ['a and d mortgage', 'ad mortgage'], domains: ['admortgage.com'] },
  { names: ['griffin funding'], domains: ['griffinfunding.com'] },
  { names: ['defy mortgage'], domains: ['defymortgage.com'] },
  { names: ['kind lending'], domains: ['kindlending.com'] },
  { names: ['champions funding'], domains: ['championsfunding.com'] },
  { names: ['newfi', 'newfi lending', 'newfi wholesale'], domains: ['newfi.com'] },
  { names: ['rocket mortgage', 'quicken loans'], domains: ['rocketmortgage.com', 'rocket.com', 'quickenloans.com'] },
  { names: ['united wholesale mortgage', 'uwm'], domains: ['uwm.com'] },
  { names: ['loandepot'], domains: ['loandepot.com'] },
  { names: ['pennymac', 'pennymac loan services'], domains: ['pennymac.com'] },
  { names: ['mr cooper', 'nationstar'], domains: ['mrcooper.com'] },
  { names: ['guaranteed rate', 'rate'], domains: ['rate.com', 'guaranteedrate.com'] },
  { names: ['better mortgage', 'bettercom'], domains: ['better.com'] },
  { names: ['fairway independent mortgage', 'fairway mortgage'], domains: ['fairway.com', 'fairwayindependentmc.com'] },
  { names: ['crosscountry mortgage', 'cross country mortgage'], domains: ['crosscountrymortgage.com'] },
  { names: ['movement mortgage'], domains: ['movement.com'] },
  { names: ['guild mortgage'], domains: ['guildmortgage.com'] },
  { names: ['cmg home loans', 'cmg financial', 'cmg mortgage'], domains: ['cmghomeloans.com', 'cmgfi.com'] },
  { names: ['amerisave', 'amerisave mortgage'], domains: ['amerisave.com'] },
  { names: ['freedom mortgage'], domains: ['freedommortgage.com'] },
  { names: ['newrez', 'caliber home loans'], domains: ['newrez.com', 'caliberhomeloans.com'] },
  { names: ['carrington mortgage'], domains: ['carringtonmortgage.com'] },
  { names: ['loan factory'], domains: ['loanfactory.com'] },
  { names: ['primelending', 'prime lending'], domains: ['primelending.com'] },
  { names: ['academy mortgage'], domains: ['academymortgage.com'] },
  { names: ['homebridge financial'], domains: ['homebridge.com'] },
  { names: ['supreme lending'], domains: ['supremelending.com'] },
  { names: ['nations lending'], domains: ['nationslending.com'] },
  { names: ['union home mortgage'], domains: ['unionhomemortgage.com'] },
  { names: ['gold star mortgage financial', 'gold star mortgage'], domains: ['goldstarfinancial.com'] },
  // Marketplaces / aggregators / directories (not lenders)
  { names: ['lendingtree'], domains: ['lendingtree.com'], reason: 'not_lender' },
  { names: ['fundrise'], domains: ['fundrise.com'], reason: 'not_lender' },
  { names: ['biggerpockets'], domains: ['biggerpockets.com'], reason: 'not_lender' },
  { names: ['private lender link'], domains: ['privatelenderlink.com'], reason: 'not_lender' },
  { names: ['baselane'], domains: ['baselane.com'], reason: 'not_lender' },
];

// Words that may trail a big lender's name without making it a different company.
const GENERIC_TAIL = /^(capital|lending|lender|lenders|loans?|financial|finance|funding|mortgage|mortgages|corp|corporation|partners|investments?|services|group|company|holdings|us|usa|i|ii|iii|spv|trust|fund|opportunity|residential|loanco|private|wholesale)( |$)/;

const index = (() => {
  const names = new Map();
  const domains = new Map();
  for (const b of BIG_LENDERS) {
    for (const n of b.names) names.set(normCompany(n), b);
    for (const d of b.domains) domains.set(d, b);
  }
  return { names, domains };
})();

// Abbreviations used in recorded / truncated lender names ("Foundation Mtg Funding", "Easy Street Cap").
const ABBREV = [[/\bmtge?\b/g, 'mortgage'], [/\bcap\b/g, 'capital'], [/\bfinl?\b/g, 'financial'], [/\blndg\b/g, 'lending'], [/\bfdg\b/g, 'funding']];
const TAIL_WORDS = ['capital', 'lending', 'lenders', 'loans', 'financial', 'finance', 'funding', 'mortgage', 'mortgages', 'corporation', 'partners', 'investments', 'services', 'holdings', 'residential', 'wholesale'];
const expandAbbrev = (n) => ABBREV.reduce((s, [re, w]) => s.replace(re, w), n);

/** Matching big-lender entry for a company name / domain, else null. */
export function bigLenderMatch(name, domain) {
  const d = rootDomainOf(domain);
  if (d && index.domains.has(d)) return index.domains.get(d);
  const n = expandAbbrev(normCompany(name));
  if (!n) return null;
  if (index.names.has(n)) return index.names.get(n);
  for (const [alias, b] of index.names) {
    // Directory names cut off at a fixed width ("Velocity Commercial Capita" for "... Capital").
    if (n.includes(' ') && n.length >= 10 && alias.startsWith(n) && alias.length - n.length <= 3 && !alias.slice(n.length).includes(' ')) return b;
    if (alias.length < 4 || !n.startsWith(alias + ' ')) continue;
    let rest = n.slice(alias.length + 1);
    while (rest && GENERIC_TAIL.test(rest)) rest = rest.replace(GENERIC_TAIL, '').trim();
    if (!rest) return b;
    // Directory names cut off mid-word ("Velocity Commercial Capita").
    if (!rest.includes(' ') && rest.length >= 4 && TAIL_WORDS.some((w) => w !== rest && w.startsWith(rest))) return b;
  }
  return null;
}

const BANK_NAME = /\bbank\b|\bbancorp\b|\bbanc\b|\bbancshares\b|\bbanking (?:company|corporation)\b|national association|\bn\.?\s?a\.?$|savings (?:and|&) loan|federal savings|\bfsb\b|bank (?:and|&) trust|\btrust company\b/i;
const CU_NAME = /credit union|\bf\.?c\.?u\.?\b|\bc\.u\.$/i;

/** 'bank' | 'credit_union' | null from the company name alone. */
export function bankOrCreditUnionByName(name) {
  const s = String(name || '');
  if (CU_NAME.test(s)) return 'credit_union';
  if (BANK_NAME.test(s)) return 'bank';
  return null;
}

// Recorded-mortgage data (SFR Analytics) also lists lenders of record that are not private lenders:
// governments (down-payment assistance), law firms / trustees, title companies, HOAs, churches, etc.
const NON_LENDER_NAME = /\b(?:county of|board of county|city of|town of|village of|state of|commonwealth|dept|department|secretary of|housing (?:finance|authority|development)|redevelopment|community (?:development|redevelopment|land trust)|habitat for humanity|hud\b|usda|veterans affairs|school district|attorneys?|law (?:firm|group|offices?)|esq\b|title (?:co|company|insurance|agency)|escrow|homeowners? assoc|hoa\b|condominium assoc|church|ministr(?:y|ies)|assembl(?:y|ies) of god|baptist|lutheran|methodist|presbyterian|catholic|diocese|university|college|hospital|custodian|fbo|ira)\b|\b(?:cnty|county|p\.?a\.?|pllc|cpa)$/i;

/** Name says it's a government body, law firm, title/escrow company, association, etc. -> reason string, else null. */
export function nonLenderByName(name) {
  const s = String(name || '').trim();
  const m = s.match(NON_LENDER_NAME);
  return m ? `name looks like a non-lender ("${m[0].trim()}")` : null;
}

export const SIZE_DEFAULTS = {
  stateLoans12: 300, // one state's recorded loans in 12 months
  metroLoans12: 200, // one metro's recorded loans in 12 months
  nationalLoans12: 500, // all recorded loans in 12 months
  quarterLoans: 100, // one state's loans in a quarter (Forecasa)
  statesActive: 20, // states with recorded loans ...
  multiStateLoans12: 100, // ... and at least this many recorded loans in 12 months nationally (when known)
  topListStates: 6, // states where it sits in a published top list
};

/** { big: boolean, reasons: [] } from activity / size hints gathered during discovery. */
export function sizeVerdict(lender, opts = {}) {
  const t = { ...SIZE_DEFAULTS, ...opts };
  const reasons = [];
  const regions = lender.activity?.byRegion || [];
  for (const r of regions) {
    if (r.loans == null) continue;
    const quarter = /–|quarter/i.test(r.period || '');
    if (quarter && r.loans >= t.quarterLoans) reasons.push(`${r.loans} loans in one quarter in ${r.scope}`);
    else if (!quarter && /metro/i.test(r.scope || '') && r.loans >= t.metroLoans12) reasons.push(`${r.loans} loans/12 mo in ${r.scope}`);
    else if (!quarter && /national/i.test(r.scope || '') && r.loans >= t.nationalLoans12) reasons.push(`${r.loans} loans/12 mo nationally`);
    else if (!quarter && !/metro|national/i.test(r.scope || '') && r.loans >= t.stateLoans12) reasons.push(`${r.loans} loans/12 mo in ${r.scope}`);
  }
  const size = lender.discovery?.size || {};
  // Many states alone is not "big": a small shop can have a few loans in 25 states. Needs real volume too.
  if (size.statesActive != null && size.statesActive >= t.statesActive && (size.loans12National == null || size.loans12National >= t.multiStateLoans12)) {
    reasons.push(`active in ${size.statesActive} states${size.loans12National != null ? ` with ${size.loans12National} loans/12 mo` : ''}`);
  }
  if (size.loans12National != null && size.loans12National >= t.nationalLoans12) reasons.push(`${size.loans12National} loans/12 mo nationally`);
  if (size.ffTier === 'national_giant' || size.ffTier === 'large_in_state') reasons.push(`FlipperForce tier: ${size.ffTier.replace(/_/g, ' ')}`);
  const listStates = new Set(regions.filter((r) => r.state && /elementix|forecasa|top|#/i.test(`${r.scope} ${r.detail || ''}`)).map((r) => r.state));
  if (listStates.size >= t.topListStates) reasons.push(`in top-lender lists of ${listStates.size} states`);
  return { big: reasons.length > 0, reasons: [...new Set(reasons)] };
}

/**
 * Sets lender.blocked (never clears an existing block) for big/national lenders, banks and credit
 * unions (by name or domain) and for size; first our client / own sites (excluded), the Lender Board export
 * (lender_board) and Miami-Dade HQs (excluded_area). Returns the same lender.
 * opts.lenderBoard: keys from loadLenderBoardKeys() (default: read the file; null = none).
 * opts.traceStage ('discover' | 'qualify'): record each rule's outcome in the research trail (field 'blocked').
 */
export function applyBlocklist(lender, opts = {}) {
  const stage = opts.traceStage || null;
  const T = (layer, result, detail) => { if (stage) trace(lender, { stage, field: 'blocked', layer, tool: TOOLS.rules, result, detail }); };
  if (lender.blocked) { T('Blocklist rules', 'skipped', `already blocked as ${lender.blocked}`); return lender; }
  const names = [lender.company, ...(lender.discovery?.aliases || [])];
  for (const n of names) {
    const e = excludedMatch(n, lender.domain);
    if (e) {
      lender.blocked = 'excluded';
      lender.notes.push(`blocklist: ${e.why}`);
      T('Excluded list (our client, our own sites)', 'blocked', `${e.why}: "${n}"${lender.domain ? ` / ${lender.domain}` : ''}`);
      return lender;
    }
  }
  T('Excluded list (our client, our own sites)', 'none', `not our client or one of our sites (${EXCLUDED.length} entries)`);
  const lbKeys = opts.lenderBoard === undefined ? loadLenderBoardKeys() : opts.lenderBoard;
  if (!lbKeys) T('Lender Board (existing list)', 'skipped', 'no Lender Board export loaded (server/data/lender_board_keys.json)');
  else {
    const m = lenderBoardMatch(lender, lbKeys);
    if (m) {
      lender.blocked = 'lender_board';
      lender.notes.push(`blocklist: already on the Lender Board (same ${m.by} ${m.value})`);
      T('Lender Board (existing list)', 'blocked', `already on the Lender Board: same ${m.by} ${m.value}`);
      return lender;
    }
    T('Lender Board (existing list)', 'none', `no domain or phone on the Lender Board export (${lbKeys.domains.size} domains, ${lbKeys.phones.size} phones)`);
  }
  const md = miamiDadeHq(lender.hq);
  if (md) {
    lender.blocked = 'excluded_area';
    lender.notes.push(`blocklist: ${md} (the Lender Board covers Miami-Dade)`);
    T('Miami-Dade HQ rule (Lender Board area)', 'blocked', `${md}; the Lender Board already covers Miami-Dade`);
    return lender;
  }
  T('Miami-Dade HQ rule (Lender Board area)', 'none', lender.hq?.state ? `HQ ${[lender.hq.city, lender.hq.state].filter(Boolean).join(', ')} is not in Miami-Dade` : 'HQ not known yet');
  for (const n of names) {
    const b = bigLenderMatch(n, lender.domain);
    if (b) {
      lender.blocked = b.reason || 'big_lender';
      const what = b.reason === 'not_lender' ? 'marketplace/directory' : 'big/national lender';
      lender.notes.push(`blocklist: ${what} (${b.names[0]})`);
      T('Big-lender / marketplace list', 'blocked', `${what}: "${n}"${lender.domain ? ` / ${lender.domain}` : ''} matches ${b.names[0]}`);
      return lender;
    }
  }
  T('Big-lender / marketplace list', 'none', `no name or domain on the list (${BIG_LENDERS.length} entries)`);
  const bc = names.map(bankOrCreditUnionByName).find(Boolean);
  if (bc) {
    lender.blocked = bc;
    lender.notes.push(`blocklist: ${bc === 'bank' ? 'bank' : 'credit union'} by name`);
    T('Bank / credit-union name rule', 'blocked', `name says ${bc === 'bank' ? 'bank' : 'credit union'}`);
    return lender;
  }
  T('Bank / credit-union name rule', 'none', 'name is not a bank or credit union');
  const nl = names.map(nonLenderByName).find(Boolean);
  if (nl) {
    lender.blocked = 'not_lender';
    lender.notes.push(`blocklist: ${nl}`);
    T('Non-lender name rule', 'blocked', nl);
    return lender;
  }
  T('Non-lender name rule', 'none', 'name is not a government body, law/title firm, association');
  if (opts.size !== false) {
    const v = sizeVerdict(lender, opts.thresholds);
    if (v.big) {
      lender.blocked = 'big_lender';
      lender.notes.push(`blocklist: size rule (${v.reasons.slice(0, 3).join('; ')})`);
      T('Size rule (recorded loans, states)', 'blocked', v.reasons.slice(0, 3).join('; '));
    } else {
      T('Size rule (recorded loans, states)', 'none', lender.activity?.loans != null ? `small enough: ${lender.activity.loans} loans (${lender.activity.scope || lender.activity.period})` : 'no size data; kept');
    }
  }
  return lender;
}
