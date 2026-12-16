// Lender leads (Lead Finder DB) - pure helpers shared by the server (CSV export) and the client list page.
// Rows come from the Lead Finder DB table lender_leads (sql/001 + sql/002), one row per lender per workspace.

// Columns the list needs (the heavy `data` / `csv` columns are read only for one lead or for the export).
export const LIST_COLUMNS = [
  'id', 'run_name', 'company', 'domain', 'website', 'grade', 'points', 'rank', 'type', 'type_confidence', 'blocked',
  'owner_name', 'owner_title', 'owner_confirmed', 'owner_email', 'owner_email_status', 'owner_phone', 'owner_linkedin',
  'phone', 'email', 'city', 'state', 'lends_in', 'google_ads', 'reviews', 'rating', 'traffic_tier',
  'loans', 'last_loan', 'loans_90d', 'why_fit', 'research_score', 'sales_status', 'sales_note', 'sales_updated_at',
  'sales_updated_by', 'first_seen', 'updated_at',
];
// Columns added by later SQL files, oldest first: sql/006 (visit estimate, marketing, WhatsApp), sql/007 (business
// phone + email), sql/008 (loan volume + average loan). If a file is not run yet the newest group is dropped first, so older columns keep working.
export const EXTRA_COLUMN_GROUPS = [
  ['visit_band', 'marketing', 'whatsapp'],
  ['business_phone', 'business_email', 'business_email_status'],
  ['loan_volume_usd', 'avg_loan_usd'],
  ['meta_pixel'],
];
export const EXTRA_LIST_COLUMNS = EXTRA_COLUMN_GROUPS.flat();

// How complete a lead's contact data is, for the 'Data' column and the default order (most complete +
// most confirmed first). have/of = fields present; confirmed = facts proven by a second source or a mailbox check.
export const COMPLETENESS_FIELDS = [
  ['owner', (l) => l.owner_name], ['owner email', (l) => l.owner_email], ['owner phone', (l) => l.owner_phone],
  ['owner LinkedIn', (l) => l.owner_linkedin], ['business phone', (l) => l.business_phone || l.phone], ['business email', (l) => l.business_email || l.email],
  ['reviews', (l) => l.reviews != null], ['traffic', (l) => l.traffic_tier], ['loans', (l) => l.loans > 0],
];
export function completeness(l) {
  const missing = COMPLETENESS_FIELDS.filter(([, f]) => !f(l)).map(([k]) => k);
  const confirmed = (l.owner_confirmed ? 1 : 0) + (l.owner_email_status === 'verified' ? 1 : 0) + (l.whatsapp ? 1 : 0);
  return { have: COMPLETENESS_FIELDS.length - missing.length, of: COMPLETENESS_FIELDS.length, confirmed, missing };
}

// What the sales team marks after a call. 'new' = not worked yet.
export const SALES_STATUSES = [
  { value: 'new', label: 'New', tone: 'neutral' },
  { value: 'called', label: 'Called - no answer', tone: 'info' },
  { value: 'talked', label: 'Talked', tone: 'info' },
  { value: 'interested', label: 'Interested', tone: 'success' },
  { value: 'meeting', label: 'Meeting booked', tone: 'success' },
  { value: 'client', label: 'Client', tone: 'success' },
  { value: 'not_interested', label: 'Not interested', tone: 'warning' },
  { value: 'wrong_data', label: 'Wrong number / not the owner', tone: 'danger' },
  { value: 'do_not_contact', label: 'Do not contact', tone: 'danger' },
];
const STATUS_VALUES = new Set(SALES_STATUSES.map((s) => s.value));
export const statusInfo = (v) => SALES_STATUSES.find((s) => s.value === v) || SALES_STATUSES[0];
export const validStatus = (v) => STATUS_VALUES.has(v);

/**
 * List tabs. In the list `grade` is the section the server worked out (schedule/rules.js leadGrade): A = good lead,
 * B = every other lead. The engine's own A/B/C fit level comes as `fit`.
 */
export const LIST_FILTERS = [{ value: 'LIVE', label: 'All leads' }, { value: 'A', label: 'Grade A: good leads' }, { value: 'B', label: 'Grade B: other leads' }, { value: 'blocked', label: 'Blocked' }];

export const GRADE_FILTERS = [
  { value: 'AB', label: 'A + B' }, { value: 'A', label: 'A' }, { value: 'B', label: 'B' }, { value: 'C', label: 'C' },
  { value: 'blocked', label: 'Blocked' }, { value: 'ALL', label: 'All' },
];

const str = (v) => (v == null ? '' : String(v));

/** Filter list rows. f: { grade, q, ads, owner, status, state, run } (all optional). */
export function filterLeads(rows, f = {}) {
  const grade = f.grade || 'AB';
  const q = str(f.q).trim().toLowerCase();
  return (rows || []).filter((l) => {
    if (grade === 'blocked') { if (!l.blocked) return false; }
    else {
      if (l.blocked && grade !== 'ALL') return false;
      // LIVE: every lead that is not blocked
      if (grade === 'AB' && !['A', 'B'].includes(l.grade)) return false;
      if (['A', 'B', 'C'].includes(grade) && l.grade !== grade) return false;
    }
    if (f.ads === 'no' && !['no', 'stopped'].includes(l.google_ads)) return false;
    if (f.ads === 'yes' && l.google_ads !== 'yes') return false;
    if (f.owner === 'confirmed' && !l.owner_confirmed) return false;
    if (f.owner === 'found' && !l.owner_name) return false;
    if (f.status && f.status !== 'any' && (l.sales_status || 'new') !== f.status) return false;
    if (f.state && f.state !== 'any' && l.state !== f.state && !(l.lends_in || []).includes(f.state)) return false;
    if (f.run && f.run !== 'any' && l.run_name !== f.run) return false;
    if (q) {
      const hay = [l.company, l.domain, l.website, l.owner_name, l.owner_title, l.city, l.state, ...(l.lends_in || []), l.phone, l.email, l.owner_phone, l.owner_email, l.business_phone, l.business_email].map(str).join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

const GRADE_ORDER = { A: 0, B: 1, C: 2 };
/** Default order: grade, then points (high first), then company. */
export function sortLeads(rows, key = 'rank', dir = 1) {
  const val = (l) => {
    switch (key) {
      case 'company': return str(l.company).toLowerCase();
      case 'owner': return l.owner_name ? str(l.owner_name).toLowerCase() : '~';
      case 'points': return -(l.points ?? -999);
      case 'reviews': return l.reviews ?? 1e9;
      case 'loans': return -(l.loans ?? 0);
      case 'last_loan': return l.last_loan ? -Date.parse(l.last_loan) : 9e15;
      case 'state': return l.state || '~';
      case 'status': return str(l.sales_status || 'new');
      case 'research': return -(l.research_score ?? -1);
      case 'complete': { const c = completeness(l); return [-(c.have + 2 * c.confirmed), GRADE_ORDER[l.grade] ?? 3, -(l.points ?? -999)]; }
      default: return [GRADE_ORDER[l.grade] ?? 3, -(l.points ?? -999), str(l.company).toLowerCase()];
    }
  };
  const cmp = (a, b) => {
    const x = val(a), y = val(b);
    if (Array.isArray(x)) { for (let i = 0; i < x.length; i++) { if (x[i] < y[i]) return -dir; if (x[i] > y[i]) return dir; } return 0; }
    return x < y ? -dir : x > y ? dir : 0;
  };
  return [...(rows || [])].sort(cmp);
}

/** Counts for the KPI cards (blocked lenders are left out of the grade counts). */
export function leadKpis(rows) {
  const kept = (rows || []).filter((l) => !l.blocked);
  const ab = kept.filter((l) => ['A', 'B'].includes(l.grade));
  return {
    total: kept.length,
    A: kept.filter((l) => l.grade === 'A').length,
    B: kept.filter((l) => l.grade === 'B').length,
    C: kept.filter((l) => l.grade === 'C').length,
    blocked: (rows || []).length - kept.length,
    abWithOwner: ab.filter((l) => l.owner_name).length,
    abOwnerConfirmed: ab.filter((l) => l.owner_confirmed).length,
    abWithPhone: ab.filter((l) => l.phone).length,
    ownerEmailsVerified: kept.filter((l) => l.owner_email_status === 'verified').length,
    ab: ab.length,
    withOwner: kept.filter((l) => l.owner_name).length,
    ownerConfirmed: kept.filter((l) => l.owner_confirmed).length,
    withPhone: kept.filter((l) => l.phone || l.owner_phone).length,
    withOwnerEmail: kept.filter((l) => l.owner_email).length,
    runningAds: kept.filter((l) => l.google_ads === 'yes').length,
    worked: kept.filter((l) => (l.sales_status || 'new') !== 'new').length,
  };
}

// Formula-looking cells (=, @, or + / - not followed by a digit) get a leading ' ; numbers and phones
// like -22 or +1 512 813 9944 stay as they are.
const FORMULA = /^(?:[=@]|[+-](?![\d\s(]))/;
const csvCell = (v) => {
  if (v == null) return '';
  let s = Array.isArray(v) ? v.join(' ') : typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (FORMULA.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * CSV text for the export. Each lead's `csv` (the engine's leads.csv row, same column order) comes first,
 * then the sales columns from the admin. Leads without a csv row fall back to the summary columns.
 * Formula-looking cells are prefixed with ' so spreadsheet apps don't run them.
 */
export function leadsToCsv(leads) {
  const list = leads || [];
  const engineCols = [];
  const seen = new Set();
  for (const l of list) for (const k of Object.keys(l.csv || {})) if (!seen.has(k)) { seen.add(k); engineCols.push(k); }
  const fallback = [
    ['First Name', (l) => str(l.owner_name).split(' ')[0]], ['Last Name', (l) => str(l.owner_name).split(' ').slice(1).join(' ')],
    ['Phone', (l) => l.phone], ['Email', (l) => l.email], ['Company', (l) => l.company], ['Title', (l) => l.owner_title],
    ['Grade', (l) => l.grade], ['Points', (l) => l.points], ['Website', (l) => l.website], ['State', (l) => l.state],
  ];
  const cols = engineCols.length ? engineCols : fallback.map(([k]) => k);
  const sales = [['Sales Status', (l) => statusInfo(l.sales_status).label], ['Sales Note', (l) => l.sales_note], ['Sales Updated', (l) => l.sales_updated_at]];
  const header = [...cols, ...sales.map(([k]) => k)];
  const lines = [header.map(csvCell).join(',')];
  for (const l of list) {
    const base = engineCols.length && l.csv ? cols.map((c) => l.csv[c]) : engineCols.length ? cols.map(() => '') : fallback.map(([, fn]) => fn(l));
    lines.push([...base, ...sales.map(([, fn]) => fn(l))].map(csvCell).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
