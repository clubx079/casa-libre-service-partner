import { config } from '../config.js';
import { httpJson } from '../http.js';

const FIELDS = [
  'places.id', 'places.displayName', 'places.formattedAddress', 'places.nationalPhoneNumber',
  'places.internationalPhoneNumber', 'places.websiteUri', 'places.rating', 'places.userRatingCount',
  'places.primaryTypeDisplayName', 'places.location', 'places.googleMapsUri', 'places.businessStatus', 'nextPageToken',
].join(',');

// Official Google Places API (New) Text Search. Up to 20 results per call, 60 per query.
export async function searchPlacesApi({ category, location, shouldStop, onPlace }) {
  if (!config.googlePlacesKey) return 0;
  let pageToken = null;
  let n = 0;
  do {
    const data = await httpJson('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: { 'X-Goog-Api-Key': config.googlePlacesKey, 'X-Goog-FieldMask': FIELDS },
      body: { textQuery: `${category} in ${location}`, pageSize: 20, ...(pageToken ? { pageToken } : {}) },
    });
    for (const p of data.places || []) {
      if (p.businessStatus === 'CLOSED_PERMANENTLY') continue;
      n += 1;
      await onPlace({
        name: p.displayName?.text, address: p.formattedAddress, phone: p.internationalPhoneNumber || p.nationalPhoneNumber,
        website: p.websiteUri || null, rating: p.rating ?? null, reviews: p.userRatingCount ?? null,
        category: p.primaryTypeDisplayName?.text || null, lat: p.location?.latitude, lng: p.location?.longitude,
        placeId: p.id, mapsUrl: p.googleMapsUri,
      });
      if (shouldStop()) return n;
    }
    pageToken = data.nextPageToken;
    if (pageToken) await new Promise((r) => setTimeout(r, 1500));
  } while (pageToken && !shouldStop());
  return n;
}
