// Build one email from a campaign step (pure). Merge fields: {{name}}, {{first_name}}, {{company}}, {{city}}.
// The system never adds an unsubscribe / opt-out line (owner's hard rule); the do-not-contact list handles stops.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function mergeValues(r = {}) {
  const name = String(r.name || '').trim();
  return { name: name || 'there', first_name: name.split(/\s+/)[0] || 'there', company: String(r.company || '').trim() || 'your company', city: String(r.city || '').trim() || 'your city' };
}
export const merge = (text, values) => String(text || '').replace(/\{\{\s*(name|first_name|company|city)\s*\}\}/gi, (_, k) => values[k.toLowerCase()] ?? '');

/**
 * step { subject, body }, recipient { name, company, city }, settings { signature, trackOpens, trackClicks },
 * tracking { base, id } (base = the sending domain's tracking address, https://track.<domain>; without it nothing is tracked).
 * Returns { subject, text, html }.
 */
export function renderEmail(step, recipient, settings = {}, tracking = {}) {
  const values = mergeValues(recipient);
  const subject = merge(step.subject, values).replace(/[\r\n]+/g, ' ').trim();
  const body = merge(step.body, values).trim();
  const signature = String(settings.signature || '').trim();
  const text = signature ? `${body}\n\n${signature}` : body;
  const base = tracking.base ? String(tracking.base).replace(/\/+$/, '') : null;
  const link = (url) => (base && settings.trackClicks && tracking.id ? `${base}/t/c/${tracking.id}?u=${encodeURIComponent(url)}` : url);
  const para = (block) => `<p>${esc(block).replace(/https?:\/\/[^\s<]+/g, (u) => `<a href="${esc(link(u.replace(/&amp;/g, '&')))}">${u}</a>`).replace(/\n/g, '<br>')}</p>`;
  let html = text.split(/\n{2,}/).map(para).join('\n');
  if (base && settings.trackOpens && tracking.id) html += `\n<img src="${base}/t/o/${tracking.id}.gif" width="1" height="1" alt="" style="display:none">`;
  return { subject, text, html: `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">${html}</div>` };
}
