// Daily lead schedule, the rules (pure, no network): settings, when a day is due, what counts as a good lead,
// which states come next and why a day stops. The engine that uses them is ./index.js.
import { STATES } from '../sources/states.js';
import { CITIES } from './cities.js';

export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
export const ALL_STATES = STATES.map((s) => s.abbr);

// What a lead can be asked to have. `has(row, data)`: row = the lender_leads row, data = the whole lead record.
// always = found while reading the lender's own site, so it costs nothing and is never switched off.
export const DATA_POINTS = {
  website: { always: true, has: (r) => Boolean(r.website) },
  traffic: { has: (r) => Boolean(r.traffic_tier || r.visit_band) },
  google_ads: { has: (r) => Boolean(r.google_ads) },
  meta_pixel: { always: true, has: (r) => Boolean(r.meta_pixel) },
  reviews: { has: (r) => r.reviews != null },
  loan_types: { always: true, has: (r, d) => Boolean(d ? d.products?.length : r.csv?.Products) },
  owner_name: { has: (r) => Boolean(r.owner_name) },
  owner_email: { has: (r) => Boolean(r.owner_email) },
  owner_phone: { has: (r) => Boolean(r.owner_phone) },
  owner_linkedin: { has: (r) => Boolean(r.owner_linkedin) },
  business_email: { has: (r) => Boolean(r.business_email) && r.business_email_status !== 'invalid' },
  business_phone: { always: true, has: (r) => Boolean(r.business_phone || r.phone) },
  whatsapp: { always: true, has: (r) => Boolean(r.whatsapp) },
};
export const POINT_KEYS = Object.keys(DATA_POINTS);
const ALWAYS = POINT_KEYS.filter((k) => DATA_POINTS[k].always);

export const SCHEDULE_DEFAULTS = {
  enabled: false,
  target: 40, // good leads a day: at least this many ...
  targetMax: 50, // ... aiming for this many
  saveMode: 'all', // 'all' = good leads + every other lead found on the way; 'good' = good leads only
  enrichOthers: true, // saveMode 'all': the other leads get the same free research as good ones (owner, contacts)
  // Paid data only for lenders that can still be a good lead and can reach this many fit points. 15 = the engine's
  // medium fit, the least a good lead can have; nearly all good leads found until 2026-12-16 had 30 or more.
  minFitPoints: 15,
  grades: ['A', 'B'], // fit levels (the engine's score: A strong, B medium, C weak) that can be a good lead
  time: '06:00',
  timezone: 'America/New_York',
  days: DAYS.slice(),
  allStates: true,
  states: [],
  grokMode: 'auto',
  collect: POINT_KEYS.slice(),
  required: ['website', 'owner_name', 'owner_email', 'business_email'],
  maxSpendUsd: 4,
  maxEmailChecks: 500,
  maxHours: 8,
};

const validZone = (z) => { try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return true; } catch { return false; } };

/** Validate the settings sent by the page. Returns { value, errors }. */
export function cleanSchedule(input = {}, current = SCHEDULE_DEFAULTS) {
  const errors = [];
  const b = { ...SCHEDULE_DEFAULTS, ...current, ...input };
  const list = (v) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);
  const number = (k, label, min, max, whole = true) => {
    const n = b[k] === '' || b[k] == null ? NaN : Number(b[k]);
    if (!Number.isFinite(n) || n < min || n > max) { errors.push(`${label} must be between ${min} and ${max}.`); return SCHEDULE_DEFAULTS[k]; }
    return whole ? Math.floor(n) : Math.round(n * 100) / 100;
  };
  const out = {
    enabled: Boolean(b.enabled),
    target: number('target', 'Good leads per day (at least)', 1, 500),
    targetMax: number('targetMax', 'Good leads per day (up to)', 1, 500),
    saveMode: b.saveMode === 'good' ? 'good' : 'all',
    enrichOthers: Boolean(b.enrichOthers),
    grades: ['A', 'B', 'C'].filter((g) => list(b.grades).includes(g)),
    time: String(b.time || ''),
    timezone: String(b.timezone || ''),
    days: DAYS.filter((d) => list(b.days).includes(d)),
    allStates: Boolean(b.allStates),
    states: [...new Set(list(b.states).map((s) => s.toUpperCase()))],
    grokMode: ['auto', 'manual', 'off'].includes(b.grokMode) ? b.grokMode : 'auto',
    collect: POINT_KEYS.filter((k) => DATA_POINTS[k].always || list(b.collect).includes(k)),
    required: POINT_KEYS.filter((k) => list(b.required).includes(k)),
    minFitPoints: number('minFitPoints', 'Fit points needed before paying', 0, 100),
    maxSpendUsd: number('maxSpendUsd', 'Paid API spend per day (US$)', 0, 100, false),
    maxEmailChecks: number('maxEmailChecks', 'Email checks per day', 0, 5000),
    maxHours: number('maxHours', 'Hours per day', 1, 23),
  };
  // Only the minimum was sent: the range moves up with it.
  if (input.targetMax === undefined && out.targetMax < out.target) out.targetMax = out.target;
  if (out.targetMax < out.target) errors.push('Good leads per day: "up to" can not be lower than "at least".');
  out.collect = POINT_KEYS.filter((k) => out.collect.includes(k) || out.required.includes(k)); // a must-have is always collected
  if (!out.grades.length) errors.push('Pick at least one fit level.');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(out.time)) errors.push('Start time must look like 06:00.');
  if (!validZone(out.timezone)) errors.push('Unknown time zone.');
  if (!out.days.length) errors.push('Pick at least one day.');
  const bad = out.states.find((s) => !ALL_STATES.includes(s));
  if (bad) errors.push(`"${bad}" is not a US state code.`);
  if (!out.allStates && !out.states.length) errors.push('Add at least one state, or pick all US states.');
  return { value: out, errors };
}

// ---------- time ----------

/** The wall clock in a time zone: { day: 'YYYY-MM-DD', weekday: 'mon', minutes }. */
export function zoned(date, timeZone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, weekday: p.weekday.slice(0, 3).toLowerCase(), minutes: Number(p.hour) * 60 + Number(p.minute) };
}
const startMinutes = (s) => { const [h, m] = s.time.split(':').map(Number); return h * 60 + m; };

/**
 * Is today's run due? The start time has passed, the day is picked, and the schedule was already set before that
 * start time (turning it on at 15:00 with a 06:00 start waits for tomorrow). A server that was down at the start
 * time catches up as soon as it is back the same day.
 */
export function dueToday(s, now = new Date()) {
  if (!s?.enabled) return null;
  const n = zoned(now, s.timezone);
  if (!s.days.includes(n.weekday) || n.minutes < startMinutes(s)) return null;
  if (s.armedAt) {
    const a = zoned(new Date(s.armedAt), s.timezone);
    if (a.day > n.day || (a.day === n.day && a.minutes > startMinutes(s))) return null;
  }
  return n.day;
}

/** The next start as { day, weekday, time, timezone }, or null when off. `doneToday`: today's run was already made. */
export function nextStart(s, now = new Date(), doneToday = false) {
  if (!s?.enabled || !s.days?.length) return null;
  const today = zoned(now, s.timezone);
  if (!doneToday && dueToday(s, now)) return { day: today.day, weekday: today.weekday, time: s.time, timezone: s.timezone, inDays: 0 };
  const noon = new Date(`${today.day}T12:00:00Z`);
  for (let add = 0; add < 8; add++) {
    if (add === 0 && (doneToday || today.minutes >= startMinutes(s))) continue;
    const d = new Date(noon.getTime() + add * 86400000);
    const weekday = DAYS[(d.getUTCDay() + 6) % 7];
    if (s.days.includes(weekday)) return { day: d.toISOString().slice(0, 10), weekday, time: s.time, timezone: s.timezone, inDays: add };
  }
  return null;
}

// ---------- good leads ----------

/** Does this saved lead count toward the day's target? */
export function isGoodLead(row, s) {
  if (!row || row.blocked || !s.grades.includes(row.grade)) return false;
  return s.required.every((k) => DATA_POINTS[k].has(row, row.data));
}

/** What src/paid/worth.js needs to know before each paid call. */
export const goodRule = (s) => ({ grades: s.grades, required: s.required, minPoints: s.minFitPoints ?? SCHEDULE_DEFAULTS.minFitPoints });

/** Blocked reason of a lead that is kept only so it is never researched (or paid for) again: saveMode 'good'. */
export const NOT_GOOD = 'not_a_good_lead';

/** The two sections people see: 'A' = good lead, 'B' = other lead, null = blocked. */
export const leadGrade = (row, s) => (!row || row.blocked ? null : isGoodLead(row, s) ? 'A' : 'B');

/** Rows for the pages and exports: `grade` becomes the section (A good / B other), `fit` keeps the engine's level. */
export const withLeadGrade = (rows, s) => (rows || []).map((r) => {
  const grade = leadGrade(r, s);
  return { ...r, fit: r.grade ?? null, grade, ...(r.csv?.Grade != null ? { csv: { ...r.csv, Grade: grade } } : {}) };
});

/** Which must-have is missing most often, for the page: { owner_email: 31, ... }. */
export function missingPoints(rows, s) {
  const out = {};
  for (const r of rows) {
    if (r.blocked || !s.grades.includes(r.grade)) continue;
    for (const k of s.required) if (!DATA_POINTS[k].has(r, r.data)) out[k] = (out[k] || 0) + 1;
  }
  return out;
}

// ---------- which lenders to look for next ----------

const DAY = 86400000;
export const DIRECTORY_REST_DAYS = 14; // the directories are read again after this long (their pages are cached that long)
export const MAPS_REST_DAYS = 60;
export const STATES_PER_ROUND = 8;
export const CITIES_PER_ROUND = 5;
export const ROUND_MAX = 40;
export const ROUND_MIN = 10;

const byOldest = (cursor) => (a, b) => String(cursor[a]?.lastAt || '').localeCompare(String(cursor[b]?.lastAt || '')) || ALL_STATES.indexOf(a) - ALL_STATES.indexOf(b);

/**
 * The next place to look: states whose directories still have unknown lenders (longest not used first), and when
 * those are used up, Google Maps city by city. null = nothing new left for now.
 * cursor: { FL: { lastAt, dirEmptyAt, cities: { 'Miami, FL': at } } }
 */
export function nextSource(s, cursor = {}, now = new Date()) {
  const allowed = s.allStates ? ALL_STATES : s.states;
  const fresh = (at, days) => at && now.getTime() - Date.parse(at) < days * DAY;
  const dir = allowed.filter((x) => !fresh(cursor[x]?.dirEmptyAt, DIRECTORY_REST_DAYS)).sort(byOldest(cursor));
  if (dir.length) return { source: 'directories', states: dir.slice(0, STATES_PER_ROUND), cities: [] };
  const picks = [];
  const sorted = allowed.slice().sort(byOldest(cursor));
  for (const st of sorted) {
    const city = (CITIES[st] || []).find((c) => !fresh(cursor[st]?.cities?.[`${c}, ${st}`], MAPS_REST_DAYS));
    if (city) picks.push([st, `${city}, ${st}`]);
    if (picks.length >= CITIES_PER_ROUND) break;
  }
  if (picks.length) return { source: 'maps', states: picks.map(([st]) => st), cities: picks.map(([, c]) => c) };
  return null;
}

/** Cursor after a round. found = lenders discovery returned; a short answer means those places are used up. */
export function advanceCursor(cursor = {}, round, { found, complete }, now = new Date()) {
  const at = now.toISOString();
  const out = structuredClone(cursor);
  for (const st of round.states) {
    out[st] = { ...(out[st] || {}), lastAt: at };
    if (round.source === 'directories' && complete && found < round.limit) out[st].dirEmptyAt = at;
  }
  // A city is asked once per rest period, whether it gave many lenders or none.
  if (round.source === 'maps' && complete) for (const c of round.cities) { const st = c.slice(-2); out[st].cities = { ...(out[st].cities || {}), [c]: at }; }
  return out;
}

/** Lenders to research in the next round, from how many of the day's leads turned out good so far (target = the most we aim for). */
export function roundLimit({ target, good, saved }) {
  const left = Math.max(0, target - good);
  const rate = Math.max(0.1, (good + 12) / (saved + 40)); // starts at 30%, then follows the real share
  return Math.max(ROUND_MIN, Math.min(ROUND_MAX, Math.ceil(left / rate)));
}

// ---------- when a day stops ----------

export const spendOf = (spend) => ({
  usd: Math.round(Object.entries(spend || {}).filter(([p]) => p !== 'millionverifier').reduce((t, [, v]) => t + (v.costUsd || 0), 0) * 10000) / 10000,
  checks: spend?.millionverifier?.calls || 0,
});

/** Totals of a day from its rounds. A retry that resumed the same files already includes the earlier try's spend. */
export function dayTotals(rounds = []) {
  const t = { good: 0, saved: 0, hidden: 0, checked: 0, usd: 0, checks: 0 };
  rounds.forEach((r, i) => {
    t.good += r.good || 0; t.saved += r.saved || 0; t.hidden += r.hidden || 0; t.checked += r.checked || 0;
    const next = rounds[i + 1];
    if (next && next.n === r.n && next.resumed) return;
    t.usd += r.usd || 0; t.checks += r.checks || 0;
  });
  t.usd = Math.round(t.usd * 10000) / 10000;
  return t;
}

export const MAX_TRIES = 3;

/** Why the day is over: { status, reason }, or null to go on with another round. */
export function stopReason(day, s, { now = new Date(), limits = [] } = {}) {
  const t = dayTotals(day.rounds);
  const last = day.rounds[day.rounds.length - 1];
  if (t.good >= day.target) return { status: 'done', reason: null };
  if (last?.status === 'cancelled') return { status: 'stopped', reason: 'Stopped by a user.' };
  if (last?.missing?.length) return { status: 'failed', reason: 'A part of the lead engine did not load. No more lenders were researched today.' };
  const lastTwo = day.rounds.slice(-2);
  if (lastTwo.length === 2 && lastTwo.every((r) => r.status === 'failed')) return { status: 'failed', reason: `Two rounds in a row failed: ${last.error || 'unknown error'}` };
  // Saving leads nobody can use costs money and uses lenders up: stop when two full rounds gave none.
  if (lastTwo.length === 2 && lastTwo.every((r) => r.status === 'completed' && (r.saved || 0) + (r.hidden || 0) >= 15 && !r.good)) return { status: 'stopped', reason: 'Two rounds in a row gave no good lead. Check the must-haves, or whether a source is down.' };
  // A round that is going always finishes: cutting it off would save half-researched leads.
  if (now.getTime() - Date.parse(day.startedAt) >= s.maxHours * 3600000) return { status: 'stopped', reason: `The limit of ${s.maxHours} hours was reached.` };
  if (t.usd >= s.maxSpendUsd * 0.98) return { status: 'stopped', reason: `The schedule's paid API limit of US$${s.maxSpendUsd.toFixed(2)} for the day was reached.` };
  if (s.collect.some((k) => /_email$/.test(k)) && t.checks >= s.maxEmailChecks * 0.98) return { status: 'stopped', reason: `The schedule's limit of ${s.maxEmailChecks} email checks for the day was reached.` };
  if (limits.length) return { status: 'stopped', reason: limits[0] };
  return null;
}

/** Engine switches for what the schedule does not collect (src/jobs.js passes them to the pipeline). */
export function engineSwitches(s) {
  const on = (k) => s.collect.includes(k);
  return {
    skipSignals: [...(on('google_ads') ? [] : ['ads']), ...(on('reviews') ? [] : ['gbp']), ...(on('traffic') ? [] : ['traffic', 'organic'])],
    dataForSeo: on('traffic') || on('google_ads'),
    emailChecks: on('owner_email') || on('business_email'),
    people: ['owner_name', 'owner_email', 'owner_phone', 'owner_linkedin'].some(on),
    enrichAll: s.saveMode !== 'good' && Boolean(s.enrichOthers),
  };
}
