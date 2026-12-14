const ownerConfirmed = (l) => {
  const dm = l.decisionMaker;
  if (!dm?.name) return '';
  if (dm.confirmed === true) return 'Confirmed';
  if (dm.confirmed === false) return 'Not confirmed';
  return '';
};
const businessEmails = (l) => (l.emails || []).filter((e) => !l.decisionMaker?.email || e.email !== l.decisionMaker.email);

// Old leads (before the business engine) have no confirmed / phone / source fields: those cells stay empty.
const COLUMNS = [
  ['Business', (l) => l.business],
  ['Category', (l) => l.category],
  ['Owner', (l) => l.decisionMaker?.name],
  ['Owner Title', (l) => l.decisionMaker?.title],
  ['Owner Confirmed', ownerConfirmed],
  ['Owner Email', (l) => l.decisionMaker?.email],
  ['Owner Email Status', (l) => (l.decisionMaker?.email ? l.decisionMaker?.emailStatus : '')],
  ['Owner Email Source', (l) => l.decisionMaker?.emailUrl || l.decisionMaker?.emailSource],
  ['Owner Phone', (l) => l.decisionMaker?.phone],
  ['Owner WhatsApp', (l) => l.decisionMaker?.whatsapp],
  ['Owner LinkedIn', (l) => l.decisionMaker?.linkedin],
  ['LinkedIn Match', (l) => l.decisionMaker?.linkedinConfidence],
  ['Business Email', (l) => businessEmails(l)[0]?.email],
  ['Business Email Status', (l) => businessEmails(l)[0]?.status],
  ['Best Email', (l) => l.email],
  ['Email Status', (l) => l.emailStatus],
  ['All Emails', (l) => l.emails?.map((e) => e.email).join('; ')],
  ['Business Phone', (l) => l.phone],
  ['Mobile', (l) => l.mobile],
  ['All Phones', (l) => l.phones?.map((p) => p.display).join('; ')],
  ['WhatsApp', (l) => l.whatsapp?.join('; ')],
  ['Website', (l) => l.website],
  ['Address', (l) => l.address],
  ['Country', (l) => l.country || l.engine?.country],
  ['Outside Searched Country', (l) => (l.outsideCountry ? 'Yes' : '')],
  ['Rating', (l) => l.rating],
  ['Reviews', (l) => l.reviews],
  ['Company LinkedIn', (l) => l.socials?.linkedinCompany],
  ['Facebook', (l) => l.socials?.facebook],
  ['Instagram', (l) => l.socials?.instagram],
  ['Other People', (l) => l.people?.filter((p) => p.name !== l.decisionMaker?.name).map((p) => `${p.name} (${p.title})`).join('; ')],
  ['Maps URL', (l) => l.mapsUrl],
  ['Source', (l) => l.source],
  ['Score', (l) => l.score],
];

const cell = (v) => {
  if (v == null) return '';
  const s = String(v);
  // Prefix formula-like values so spreadsheets don't execute them.
  const safe = /^[=+\-@]/.test(s) && !/^\+\d/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function toCsv(leads) {
  return [COLUMNS.map(([h]) => h).join(','), ...leads.map((l) => COLUMNS.map(([, f]) => cell(f(l))).join(','))].join('\r\n');
}
