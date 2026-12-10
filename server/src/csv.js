const COLUMNS = [
  ['Business', (l) => l.business],
  ['Category', (l) => l.category],
  ['Decision Maker', (l) => l.decisionMaker?.name],
  ['Title', (l) => l.decisionMaker?.title],
  ['Decision Maker Email', (l) => l.decisionMaker?.email],
  ['DM Email Status', (l) => l.decisionMaker?.emailStatus],
  ['Decision Maker LinkedIn', (l) => l.decisionMaker?.linkedin],
  ['LinkedIn Match', (l) => l.decisionMaker?.linkedinConfidence],
  ['Best Email', (l) => l.email],
  ['Email Status', (l) => l.emailStatus],
  ['All Emails', (l) => l.emails?.map((e) => e.email).join('; ')],
  ['Phone', (l) => l.phone],
  ['Mobile', (l) => l.mobile],
  ['All Phones', (l) => l.phones?.map((p) => p.display).join('; ')],
  ['WhatsApp', (l) => l.whatsapp?.join('; ')],
  ['Website', (l) => l.website],
  ['Address', (l) => l.address],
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
