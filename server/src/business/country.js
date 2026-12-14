// Which country a discovered place is in, from what the listing says: its address (country name, or a US
// "City, ST 12345" line), its phone number (country code, or a number valid only in another country), and its
// coordinates (far from the searched location). Used to leave out places outside the searched country
// ("plomero" in Asunción returned plumbers in Orlando, FL). Pure: no network.
import { parsePhoneNumberFromString } from 'libphonenumber-js/max';

const strip = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// Country names as addresses write them (English, Spanish, Portuguese) -> ISO2.
const COUNTRY_NAMES = [
  ['united states of america', 'US'], ['united states', 'US'], ['estados unidos', 'US'], ['ee\\. ?uu\\.?', 'US'], ['eeuu', 'US'], ['usa', 'US'], ['u\\.s\\.a\\.', 'US'],
  ['paraguay', 'PY'], ['bolivia', 'BO'], ['uruguay', 'UY'], ['venezuela', 'VE'], ['el salvador', 'SV'],
  ['argentina', 'AR'], ['brasil', 'BR'], ['brazil', 'BR'], ['chile', 'CL'], ['peru', 'PE'], ['colombia', 'CO'], ['ecuador', 'EC'],
  ['mexico', 'MX'], ['guatemala', 'GT'], ['honduras', 'HN'], ['nicaragua', 'NI'], ['costa rica', 'CR'], ['panama', 'PA'],
  ['republica dominicana', 'DO'], ['dominican republic', 'DO'], ['puerto rico', 'PR'], ['cuba', 'CU'],
  ['espana', 'ES'], ['spain', 'ES'], ['portugal', 'PT'], ['canada', 'CA'], ['united kingdom', 'GB'], ['germany', 'DE'], ['alemania', 'DE'],
  ['france', 'FR'], ['francia', 'FR'], ['italy', 'IT'], ['italia', 'IT'],
];
const US_STATES = new Set('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' '));

/** Country of a one-line address, or null. "..., Orlando, FL 32806" -> US; "..., Asunción, Paraguay" -> PY. */
export function addressCountry(address) {
  const a = String(address || '').trim();
  if (!a) return null;
  // Only the last part of the address names the country ("Av. Brasil 2345, Montevideo" is a street, not Brazil).
  const parts = strip(a).split(',').map((x) => x.replace(/\b\d[\d-]*\b/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const tail = parts.length > 1 ? parts[parts.length - 1] : '';
  const hit = tail && COUNTRY_NAMES.find(([n]) => new RegExp(`^(?:${n})$`, 'i').test(tail));
  if (hit) return hit[1];
  // US style "City, ST 12345" (state code + 5-digit ZIP).
  const us = a.match(/(?:,|\s)\s*([A-Z]{2})\s+(\d{5})(?:-\d{4})?\s*(?:,|$)/);
  if (us && US_STATES.has(us[1])) return 'US';
  return null;
}

/**
 * Country of a listing phone. A +code number says it outright; a national number that is valid in the searched
 * country is local; one that is invalid there but valid in the US is a US number. Returns ISO2 or null.
 */
export function phoneCountry(raw, jobCountry = null) {
  const s = String(raw || '').trim();
  if (!s || s.replace(/\D/g, '').length < 7) return null;
  if (/^(\+|00)/.test(s)) {
    const p = parsePhoneNumberFromString(s.replace(/^00/, '+'));
    return p?.isValid() ? p.country || null : null;
  }
  if (jobCountry) {
    const local = parsePhoneNumberFromString(s, jobCountry);
    if (local?.isValid()) return jobCountry;
  }
  const us = parsePhoneNumberFromString(s, 'US');
  if (us?.isValid()) return 'US';
  return null;
}

/** Great-circle distance in km. */
export function km(a, b) {
  const R = 6371; const r = (x) => (x * Math.PI) / 180;
  const dLat = r(b.lat - a.lat); const dLng = r(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const FAR_KM = 1500;
const okCoord = (p) => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)) && !(Number(p.lat) === 0 && Number(p.lng) === 0);

/**
 * Is this place outside the searched country? place: { address, phone, lat, lng }; geo: { countryCode, lat, lng }.
 * The address decides when it names a country; else the phone; else the coordinates (over 1,500 km from the
 * searched location). Returns { outside, country, basis } (country = where the place seems to be, when known).
 */
export function placeOutsideCountry(place, geo) {
  const job = String(geo?.countryCode || '').toUpperCase();
  if (!job) return { outside: false, country: null, basis: 'searched country unknown' };
  const ac = addressCountry(place?.address);
  if (ac) return { outside: ac !== job, country: ac, basis: `address "${String(place.address).slice(0, 80)}"` };
  const pc = phoneCountry(place?.phone, job);
  if (pc) return { outside: pc !== job, country: pc, basis: `phone ${place.phone}` };
  if (okCoord(place) && okCoord(geo)) {
    const d = km({ lat: Number(place.lat), lng: Number(place.lng) }, { lat: Number(geo.lat), lng: Number(geo.lng) });
    if (d > FAR_KM) return { outside: true, country: null, basis: `${Math.round(d)} km from the searched location` };
  }
  return { outside: false, country: null, basis: 'nothing says another country' };
}

/** The searched country of a job from its saved leads (most common listing-phone country), when geocoding is not available. */
export function majorityCountry(leads = []) {
  const n = new Map();
  for (const l of leads) {
    const raw = l?.phones?.find((p) => p.source === 'listing')?.e164 || null;
    const c = raw ? phoneCountry(raw) : addressCountry(l?.address);
    if (c) n.set(c, (n.get(c) || 0) + 1);
  }
  return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}
