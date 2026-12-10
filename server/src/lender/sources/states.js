// US states: abbreviation, name and URL slug (as used by the lender directories).
export const STATES = [
  ['AL', 'Alabama'], ['AK', 'Alaska'], ['AZ', 'Arizona'], ['AR', 'Arkansas'], ['CA', 'California'],
  ['CO', 'Colorado'], ['CT', 'Connecticut'], ['DE', 'Delaware'], ['DC', 'District of Columbia'], ['FL', 'Florida'],
  ['GA', 'Georgia'], ['HI', 'Hawaii'], ['ID', 'Idaho'], ['IL', 'Illinois'], ['IN', 'Indiana'], ['IA', 'Iowa'],
  ['KS', 'Kansas'], ['KY', 'Kentucky'], ['LA', 'Louisiana'], ['ME', 'Maine'], ['MD', 'Maryland'],
  ['MA', 'Massachusetts'], ['MI', 'Michigan'], ['MN', 'Minnesota'], ['MS', 'Mississippi'], ['MO', 'Missouri'],
  ['MT', 'Montana'], ['NE', 'Nebraska'], ['NV', 'Nevada'], ['NH', 'New Hampshire'], ['NJ', 'New Jersey'],
  ['NM', 'New Mexico'], ['NY', 'New York'], ['NC', 'North Carolina'], ['ND', 'North Dakota'], ['OH', 'Ohio'],
  ['OK', 'Oklahoma'], ['OR', 'Oregon'], ['PA', 'Pennsylvania'], ['RI', 'Rhode Island'], ['SC', 'South Carolina'],
  ['SD', 'South Dakota'], ['TN', 'Tennessee'], ['TX', 'Texas'], ['UT', 'Utah'], ['VT', 'Vermont'],
  ['VA', 'Virginia'], ['WA', 'Washington'], ['WV', 'West Virginia'], ['WI', 'Wisconsin'], ['WY', 'Wyoming'],
].map(([abbr, name]) => ({ abbr, name, slug: name.toLowerCase().replace(/\s+/g, '-') }));

const byKey = new Map();
for (const s of STATES) {
  byKey.set(s.abbr.toLowerCase(), s);
  byKey.set(s.name.toLowerCase(), s);
  byKey.set(s.slug, s);
}
byKey.set('washington-dc', byKey.get('dc'));
byKey.set('d.c.', byKey.get('dc'));

/** "TX" / "texas" / "Texas" / "new-york" -> { abbr, name, slug } or null. */
export function stateFrom(x) {
  if (!x) return null;
  return byKey.get(String(x).trim().toLowerCase()) || null;
}

/** Normalize a list of state inputs; empty input -> all states. */
export function resolveStates(list) {
  if (!list || !list.length) return STATES.slice();
  const out = [];
  for (const x of list) {
    const s = stateFrom(x);
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

/** Find a state abbreviation at the end of "City, ST" / "City, State". */
export function stateInText(text) {
  const m = String(text || '').match(/,\s*([A-Za-z][A-Za-z .]+?)\s*(\d{5})?\s*$/);
  return m ? stateFrom(m[1])?.abbr || null : null;
}
