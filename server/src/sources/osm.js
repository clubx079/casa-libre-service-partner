import { httpJson } from '../http.js';

// Common business categories mapped to OpenStreetMap tags.
const TAGS = {
  dentist: ['amenity=dentist', 'healthcare=dentist'],
  doctor: ['amenity=doctors', 'healthcare=doctor'],
  clinic: ['amenity=clinic', 'healthcare=clinic'],
  pharmacy: ['amenity=pharmacy'],
  restaurant: ['amenity=restaurant'],
  cafe: ['amenity=cafe'],
  coffee: ['amenity=cafe'],
  bar: ['amenity=bar', 'amenity=pub'],
  bakery: ['shop=bakery'],
  gym: ['leisure=fitness_centre'],
  fitness: ['leisure=fitness_centre'],
  hotel: ['tourism=hotel'],
  lawyer: ['office=lawyer'],
  attorney: ['office=lawyer'],
  'law firm': ['office=lawyer'],
  accountant: ['office=accountant'],
  'real estate': ['office=estate_agent'],
  realtor: ['office=estate_agent'],
  insurance: ['office=insurance'],
  plumber: ['craft=plumber'],
  electrician: ['craft=electrician'],
  roofer: ['craft=roofer'],
  carpenter: ['craft=carpenter'],
  hvac: ['craft=hvac'],
  'hair salon': ['shop=hairdresser'],
  salon: ['shop=hairdresser', 'shop=beauty'],
  barber: ['shop=hairdresser'],
  spa: ['leisure=spa', 'shop=beauty'],
  beauty: ['shop=beauty'],
  veterinarian: ['amenity=veterinary'],
  vet: ['amenity=veterinary'],
  'car repair': ['shop=car_repair'],
  mechanic: ['shop=car_repair'],
  'car dealer': ['shop=car'],
  florist: ['shop=florist'],
  'marketing agency': ['office=advertising_agency', 'office=marketing'],
  agency: ['office=advertising_agency', 'office=company'],
  'software company': ['office=it', 'office=software'],
  'it services': ['office=it'],
  school: ['amenity=school'],
  architect: ['office=architect'],
  photographer: ['craft=photographer', 'shop=photo'],
  optician: ['shop=optician', 'healthcare=optometrist'],
  physiotherapist: ['healthcare=physiotherapist'],
  chiropractor: ['healthcare=chiropractor'],
};

function tagsFor(category) {
  const c = category.toLowerCase().trim().replace(/s$/, '');
  const hit = TAGS[c] || Object.entries(TAGS).find(([k]) => c.includes(k))?.[1];
  return hit || [];
}

const esc = (s) => s.replace(/[^\p{L}\p{N} '&-]/gu, '');

export function buildOverpassQuery(category, geo, limit) {
  const area = geo.osmType === 'relation'
    ? `area(${3600000000 + Number(geo.osmId)})->.a;`
    : '';
  const scope = area ? '(area.a)' : `(${geo.bbox.south},${geo.bbox.west},${geo.bbox.north},${geo.bbox.east})`;
  const filters = tagsFor(category).map((t) => { const [k, v] = t.split('='); return `nwr["${k}"="${v}"]["name"]${scope};`; });
  const word = esc(category.trim().replace(/s$/i, ''));
  filters.push(`nwr["name"~"${word}",i][~"^(shop|amenity|office|craft|healthcare|tourism|leisure)$"~"."]${scope};`);
  return `[out:json][timeout:60];${area}(${filters.join('')});out center tags ${Math.max(limit * 3, 100)};`;
}

export async function searchOsm({ category, geo, limit = 100 }) {
  if (!geo) return [];
  const q = buildOverpassQuery(category, geo, limit);
  let data = null;
  for (const endpoint of ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter']) {
    data = await httpJson(endpoint, {
      method: 'POST', body: 'data=' + encodeURIComponent(q), timeoutMs: 70000,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    }).catch(() => null);
    if (data) break;
  }
  return (data?.elements || []).filter((e) => e.tags?.name).map((e) => {
    const t = e.tags;
    const addr = [t['addr:housenumber'] && `${t['addr:housenumber']} ${t['addr:street'] || ''}`.trim() || t['addr:street'],
      t['addr:city'], t['addr:state'], t['addr:postcode']].filter(Boolean).join(', ');
    return {
      name: t.name,
      category: t.amenity || t.shop || t.office || t.craft || t.healthcare || t.tourism || t.leisure || null,
      address: addr || null,
      phone: t.phone || t['contact:phone'] || t['contact:mobile'] || null,
      website: t.website || t['contact:website'] || t.url || null,
      email: t.email || t['contact:email'] || null,
      facebook: t['contact:facebook'] || null,
      instagram: t['contact:instagram'] || null,
      lat: e.lat ?? e.center?.lat ?? null,
      lng: e.lon ?? e.center?.lon ?? null,
      placeId: `osm:${e.type}/${e.id}`,
      mapsUrl: `https://www.openstreetmap.org/${e.type}/${e.id}`,
    };
  });
}
