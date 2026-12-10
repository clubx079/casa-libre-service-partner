// Backup source: Google Maps public pages through the existing Playwright scraper (no Google APIs).
// Off by default; use for areas the directories don't cover. Slow and polite: one tab, few results.
import { scrapeGoogleMaps } from '../../sources/googleMaps.js';
import { normalizePhone } from '../../extract.js';
import { stateInText } from './states.js';

const SOURCE = 'google_maps';
export const DEFAULT_MAPS_QUERIES = ['hard money lender', 'private money lender', 'DSCR lender'];
const LENDERISH = /lender|lending|mortgage|loan|financ|capital|investment|funding/i;
const NOT_TARGET = /\bbank\b|credit union|atm|insurance|real estate agen|realtor|title company|tax|accountant|attorney|law firm|pawn|payday|auto|car |check cashing/i;

/** Map a Google Maps place to a raw lender entry (null when it is clearly not a private lender). */
export function placeToEntry(place, query, location) {
  if (!place?.name) return null;
  const cat = String(place.category || '');
  if (cat && (!LENDERISH.test(cat + ' ' + place.name) || NOT_TARGET.test(cat))) return null;
  const phone = place.phone ? normalizePhone(place.phone, 'US') : null;
  const st = stateInText(String(place.address || '').replace(/\s+\d{5}(-\d{4})?\s*$/, '').replace(/,\s*United States$/, ''));
  return {
    company: place.name,
    website: place.website || null,
    sourceProfileUrl: place.mapsUrl || null,
    hq: { city: null, state: st, address: place.address || null },
    phone: phone ? { value: place.phone, e164: phone.e164, source: SOURCE, url: place.mapsUrl || null } : null,
    discoveredFrom: { source: SOURCE, url: place.mapsUrl || null, detail: `Maps "${query}" in ${location}${cat ? ' — ' + cat : ''}` },
    gbp: place.rating != null || place.reviews != null ? { rating: place.rating ?? null, reviews: place.reviews ?? null, url: place.mapsUrl || null, name: place.name } : null,
    regionState: st,
  };
}

/** Yields raw entries for each (query, city). cities: ['Miami, FL', ...]. */
export async function* discoverMaps({ cities = [], queries = DEFAULT_MAPS_QUERIES, perQuery = 20, log, scrape = scrapeGoogleMaps }) {
  for (const location of cities) {
    for (const q of queries) {
      const found = [];
      let n = 0;
      await scrape({
        category: q, location, geo: null, tabs: 1,
        shouldStop: () => n >= perQuery,
        onPlace: (p) => { n++; const e = placeToEntry(p, q, location); if (e) found.push(e); },
        onLog: log,
      }).catch((e) => log?.(`maps: ${q} in ${location} failed: ${e.message}`));
      log?.(`maps: "${q}" in ${location} → ${found.length} lender-like places`);
      for (const e of found) yield e;
    }
  }
}
