// Official state open-data copies of the business registers (Socrata JSON, free, no key):
//  - New York  data.ny.gov  "Active Corporations" (n9v6-gdp6): chairman/CEO name of corporations (LLCs have none).
//  - Colorado  data.colorado.gov "Business Entities" (4ykn-tg5h): entity + registered agent only, no officers.
import { cachedJson } from '../cache.js';
import { cleanPersonName, isPersonName } from '../names.js';

export const soqlString = (s) => String(s).replace(/'/g, "''").toUpperCase();

export function likeTerm(name) {
  // Core words of the name, without legal suffix, for a LIKE '%...%' search.
  return String(name || '').toUpperCase().replace(/&/g, ' AND ').replace(/[.'’]/g, '').replace(/,/g, ' ')
    .replace(/\b(LLC|L L C|INC|INCORPORATED|CORP|CORPORATION|CO|COMPANY|LTD|LP|LLP|PLLC)\b/g, ' ').replace(/[^A-Z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

/** Map one NY row to a register entry. Exported for tests. */
export function nyRowToEntry(row) {
  const officers = [];
  if (row.chairman_name) {
    const name = cleanPersonName(row.chairman_name);
    // NY files the "chief executive officer" of a corporation in the chairman fields.
    officers.push({ title: 'CEO', rawName: row.chairman_name, name, isPerson: isPersonName(name), address: [row.chairman_city, row.chairman_state].filter(Boolean).join(', ') });
  }
  return {
    url: `https://data.ny.gov/resource/n9v6-gdp6.json?dos_id=${row.dos_id}`,
    state: 'NY',
    company: row.current_entity_name,
    entityType: row.entity_type,
    documentNumber: row.dos_id,
    status: 'Active',
    principalAddress: [row.location_address_1, row.location_city, row.location_state, row.location_zip].filter(Boolean).join(', ') || null,
    mailingAddress: [row.dos_process_address_1, row.dos_process_city, row.dos_process_state, row.dos_process_zip].filter(Boolean).join(', ') || null,
    cities: [row.location_city, row.chairman_city, row.dos_process_city].filter(Boolean),
    agent: row.registered_agent_name ? { name: row.registered_agent_name, address: row.registered_agent_city || '' } : null,
    officers,
    agency: 'New York Department of State (data.ny.gov)',
  };
}

/** Map one CO row to a register entry (no officers; an individual agent is kept as agent only). */
export function coRowToEntry(row) {
  const agentName = row.agentorganizationname || [row.agentfirstname, row.agentmiddlename, row.agentlastname].filter(Boolean).join(' ');
  return {
    url: `https://data.colorado.gov/resource/4ykn-tg5h.json?entityid=${row.entityid}`,
    state: 'CO',
    company: String(row.entityname || '').replace(/,\s*(delinquent|dissolved|withdrawn|expired|voluntarily|administratively|converted|merged).*$/i, '').trim(),
    entityType: row.entitytype,
    documentNumber: row.entityid,
    status: row.entitystatus,
    principalAddress: [row.principaladdress1, row.principalcity, row.principalstate, row.principalzipcode].filter(Boolean).join(', ') || null,
    cities: [row.principalcity, row.mailingcity].filter(Boolean),
    agent: agentName ? { name: agentName, individual: !row.agentorganizationname, address: row.agentprincipalcity || '' } : null,
    officers: [],
    agency: 'Colorado Secretary of State (data.colorado.gov)',
  };
}

export async function lookupNy(ctx) {
  const term = likeTerm(ctx.names[0]);
  if (term.length < 4) return [];
  const url = `https://data.ny.gov/resource/n9v6-gdp6.json?$limit=15&$where=${encodeURIComponent(`upper(current_entity_name) like '%${soqlString(term)}%'`)}`;
  const rows = await (ctx.fetchJson || cachedJson)(url, { ns: 'register-ny', minIntervalMs: 500, maxAgeDays: 60, offline: ctx.offline });
  return Array.isArray(rows) ? rows.map(nyRowToEntry) : [];
}

export async function lookupCo(ctx) {
  const term = likeTerm(ctx.names[0]);
  if (term.length < 4) return [];
  const url = `https://data.colorado.gov/resource/4ykn-tg5h.json?$limit=15&$where=${encodeURIComponent(`upper(entityname) like '%${soqlString(term)}%'`)}`;
  const rows = await (ctx.fetchJson || cachedJson)(url, { ns: 'register-co', minIntervalMs: 500, maxAgeDays: 60, offline: ctx.offline });
  return Array.isArray(rows) ? rows.map(coRowToEntry) : [];
}
