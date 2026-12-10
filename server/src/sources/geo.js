import { httpJson } from '../http.js';

const cache = new Map();
let lastCall = 0;

// Nominatim (OpenStreetMap) geocoding: free, max 1 request/second.
export async function geocode(location) {
  const key = location.trim().toLowerCase();
  if (cache.has(key)) return cache.get(key);
  const wait = 1100 - (Date.now() - lastCall);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCall = Date.now();
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&addressdetails=1&q=${encodeURIComponent(location)}`;
  const [hit] = await httpJson(url).catch(() => []);
  if (!hit) { cache.set(key, null); return null; }
  const [south, north, west, east] = hit.boundingbox.map(Number);
  const geo = {
    lat: Number(hit.lat), lng: Number(hit.lon), bbox: { south, north, west, east },
    countryCode: (hit.address?.country_code || '').toUpperCase() || null,
    displayName: hit.display_name, osmType: hit.osm_type, osmId: hit.osm_id,
  };
  cache.set(key, geo);
  return geo;
}

// Split a bounding box into n x n cell centers, nearest to the center first.
export function gridCenters(bbox, n) {
  const pts = [];
  const dLat = (bbox.north - bbox.south) / n, dLng = (bbox.east - bbox.west) / n;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    pts.push({ lat: bbox.south + dLat * (i + 0.5), lng: bbox.west + dLng * (j + 0.5) });
  }
  const c = { lat: (bbox.north + bbox.south) / 2, lng: (bbox.east + bbox.west) / 2 };
  return pts.sort((a, b) => Math.hypot(a.lat - c.lat, a.lng - c.lng) - Math.hypot(b.lat - c.lat, b.lng - c.lng));
}
