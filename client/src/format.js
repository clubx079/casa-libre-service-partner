export const num = (n) => (n == null ? '—' : Number(n).toLocaleString('en-US'))

// Daily lead quota: 0 = no limit.
export const quotaText = (q) => (q ? num(q) : 'No limit')

export const pct = (part, whole) => (whole ? `${((part / whole) * 100).toFixed(part === whole || part === 0 ? 0 : 1)}%` : '—')

export const dateTime = (iso) => (iso
  ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  : '—')

export const duration = (ms = 0) => {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

export const domainOf = (url) => {
  try { return new URL(url).hostname.replace(/^www\./, '') } catch { return url }
}

export const sentence = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s)

export const jobTitle = (job) => `${sentence(job.category)} in ${job.location}`

// Titles scraped from websites sometimes run into contact details: "Founder Call/text: 312... a@b.com".
export const cleanTitle = (t) => (t || '')
  .split(/\s+(?:call|text|phone|tel|email|e-mail)\b|\s+[+(]?\d[\d\s().-]{6,}|\s+\S+@\S+/i)[0]
  .replace(/[\s:/|·,-]+$/, '')
  .trim()
