// CSV import for contact lists, parsed in the browser only. Nothing is uploaded.

export const MAX_IMPORT = 10000

/** Parse CSV text (comma, semicolon or tab separated; quoted fields allowed) into rows of strings. */
export function parseCsv(text) {
  const firstLine = text.slice(0, text.indexOf('\n') + 1 || text.length)
  const sep = [',', ';', '\t'].map((d) => [d, firstLine.split(d).length]).sort((a, b) => b[1] - a[1])[0][0]
  const rows = []
  let row = []
  let field = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++ } else if (ch === '"') quoted = false
      else field += ch
    } else if (ch === '"') quoted = true
    else if (ch === sep) { row.push(field); field = '' }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(field); rows.push(row); row = []; field = ''
    } else field += ch
  }
  if (field || row.length) { row.push(field); rows.push(row) }
  return rows.filter((r) => r.some((v) => v.trim()))
}

const EMAIL_RE = /[^\s@,;<>"']+@[^\s@,;<>"']+\.[a-z]{2,}/i

const COLUMNS = {
  email: /e-?mail|correo/i,
  first_name: /^first|^nombre$/i,
  last_name: /^last|^surname|^apellido/i,
  company: /company|business|organi[sz]ation|empresa/i,
  city: /^city|ciudad/i,
  state: /^state|^province|^region/i,
  mv: /^(result|quality|mv|millionverifier|verification)/i,
}

// MillionVerifier export results mapped to our statuses.
const MV_MAP = { ok: 'valid', valid: 'valid', good: 'valid', invalid: 'invalid', bad: 'invalid', disposable: 'invalid', catch_all: 'catch_all', 'catch-all': 'catch_all', catchall: 'catch_all', unknown: 'unknown' }

/**
 * Turn CSV text (or one address per line) into contacts.
 * Returns { contacts, skipped, duplicates, truncated }.
 */
export function contactsFromText(text) {
  const rows = parseCsv(text)
  if (!rows.length) return { contacts: [], skipped: 0, duplicates: 0, truncated: false }
  const header = rows[0].map((h) => h.trim())
  const hasHeader = !header.some((h) => EMAIL_RE.test(h)) && header.some((h) => COLUMNS.email.test(h))
  const col = {}
  if (hasHeader) {
    for (const [key, re] of Object.entries(COLUMNS)) {
      const taken = new Set(Object.values(col))
      const i = header.findIndex((h, j) => !taken.has(j) && re.test(h))
      if (i >= 0) col[key] = i
    }
  }
  const seen = new Set()
  const contacts = []
  let skipped = 0
  let duplicates = 0
  let truncated = false
  for (const r of hasHeader ? rows.slice(1) : rows) {
    const raw = col.email != null ? r[col.email] : r.find((v) => EMAIL_RE.test(v))
    const email = (raw || '').match(EMAIL_RE)?.[0]?.toLowerCase()
    if (!email) { skipped++; continue }
    if (seen.has(email)) { duplicates++; continue }
    if (contacts.length >= MAX_IMPORT) { truncated = true; break }
    seen.add(email)
    const get = (k) => (col[k] != null ? (r[col[k]] || '').trim() : '')
    contacts.push({
      email,
      first_name: get('first_name'),
      last_name: get('last_name'),
      company: get('company'),
      city: get('city'),
      state: get('state'),
      mv: MV_MAP[get('mv').toLowerCase()] || 'not_checked',
    })
  }
  return { contacts, skipped, duplicates, truncated }
}
