// Map listing -> the start of a search lead (listing facts only). People, emails, phones from the website,
// WhatsApp, LinkedIn and socials are researched by the business engine (src/business/engine.js), the same engine
// and rules as lender leads. The old enrichment that guessed owner emails from name patterns is gone: an owner
// email is only ever one published on a page or a mailbox the mail server confirmed.
import { isGenericEmail, normalizePhone } from '../extract.js';
export { leadScore } from '../business/engine.js';

/**
 * A discovered place -> base lead. opts: { country } (ISO2 of the searched location, for local phone numbers).
 */
export function baseLeadFromPlace(place, opts = {}) {
  const lead = {
    business: place.name,
    category: place.category || null,
    address: place.address || null,
    website: place.website || null,
    rating: place.rating ?? null,
    reviews: place.reviews ?? null,
    mapsUrl: place.mapsUrl || null,
    source: place.source,
    lat: place.lat ?? null,
    lng: place.lng ?? null,
    ...(place.placeId ? { placeId: place.placeId } : {}),
    phone: null,
    phones: [],
    whatsapp: [],
    email: null,
    emailStatus: null,
    emails: [],
    decisionMaker: null,
    people: [],
    socials: {},
    notes: [],
  };
  const mainPhone = place.phone ? normalizePhone(place.phone, opts.country) : null;
  if (mainPhone) lead.phones.push({ ...mainPhone, source: 'listing' });
  lead.phone = mainPhone?.display || null;
  if (place.email) lead.emails.push({ email: String(place.email).toLowerCase(), source: 'listing', type: isGenericEmail(String(place.email).toLowerCase()) ? 'generic' : 'personal' });
  if (place.facebook) lead.socials.facebook = place.facebook;
  if (place.instagram) lead.socials.instagram = place.instagram;
  return lead;
}
