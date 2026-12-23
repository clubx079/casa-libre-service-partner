// Build one email from a campaign step (pure). Merge fields: {{name}}, {{first_name}}, {{company}}, {{city}}.
// The system never adds an unsubscribe / opt-out line (owner's hard rule); the do-not-contact list handles stops.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function mergeValues(r = {}) {
  const name = String(r.name || '').trim();
  return { name: name || 'there', first_name: name.split(/\s+/)[0] || 'there', company: String(r.company || '').trim() || 'your company', city: String(r.city || '').trim() || 'your city' };
}
export const merge = (text, values) => String(text || '').replace(/\{\{\s*(name|first_name|company|city)\s*\}\}/gi, (_, k) => values[k.toLowerCase()] ?? '');

/** Designs a step can use: 'plain' (default, a normal-looking email) or 'casa-libre' (the Casa-Libre email design). */
export const DESIGNS = ['plain', 'casa-libre'];

/**
 * step { subject, body, design?, button? }, recipient { name, company, city }, settings { signature, trackOpens, trackClicks },
 * tracking { base, id } (base = the sending domain's tracking address, https://track.<domain>; without it nothing is tracked),
 * opts { from } (the sending inbox; the Casa-Libre design's reply button writes to it, so the reply is tracked and forwarded).
 * Returns { subject, text, html }.
 */
export function renderEmail(step, recipient, settings = {}, tracking = {}, opts = {}) {
  const values = mergeValues(recipient);
  const subject = merge(step.subject, values).replace(/[\r\n]+/g, ' ').trim();
  const body = merge(step.body, values).trim();
  const signature = String(settings.signature || '').trim();
  const text = signature ? `${body}\n\n${signature}` : body;
  const base = tracking.base ? String(tracking.base).replace(/\/+$/, '') : null;
  const link = (url) => (base && settings.trackClicks && tracking.id ? `${base}/t/c/${tracking.id}?u=${encodeURIComponent(url)}` : url);
  const pixel = base && settings.trackOpens && tracking.id ? `\n<img src="${base}/t/o/${tracking.id}.gif" width="1" height="1" alt="" style="display:none">` : '';
  if (step.design === 'casa-libre') return { subject, text, html: casaLibreHtml({ subject, text, button: step.button, from: opts.from, link, pixel }) };
  const para = (block) => `<p>${esc(block).replace(/https?:\/\/[^\s<]+/g, (u) => `<a href="${esc(link(u.replace(/&amp;/g, '&')))}">${u}</a>`).replace(/\n/g, '<br>')}</p>`;
  const html = text.split(/\n{2,}/).map(para).join('\n') + pixel;
  return { subject, text, html: `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">${html}</div>` };
}

// ---------- the Casa-Libre design (same look as the approved Casa-Libre emails: logo, black box, reply button) ----------
// The body is read in blocks split by blank lines:
//   1 greeting ("Hola,") · 2 headline (big, bold) · 3 intro · the first block whose lines after the first start with "- " = the
//   black box (first line = its title, "- " lines = the checked items) · every block after the box = closing paragraphs (sign-off too).
// Blocks before the box beyond the first three are extra intro paragraphs. Without a box block everything is plain paragraphs.
const SITE = 'https://casa-libre.com.py';
const P = 'font-size:15px;line-height:1.6;color:rgba(17,17,17,.78);margin:0 0 14px';
const APPS = [['App Store', 'https://apps.apple.com/us/app/casa-libre/id6822493219'], ['Google Play', 'https://play.google.com/store/apps/details?id=py.casalibre.mobile']];
const isBox = (b) => { const l = b.split('\n'); return l.length > 1 && l.slice(1).every((x) => /^\s*-\s+/.test(x)); };

export function casaLibreHtml({ subject, text, button, from, link = (u) => u, pixel = '' }) {
  const blocks = text.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  const boxAt = blocks.findIndex(isBox);
  const before = boxAt >= 0 ? blocks.slice(0, boxAt) : blocks;
  const after = boxAt >= 0 ? blocks.slice(boxAt + 1) : [];
  const [greeting, headline, ...intro] = before;
  const para = (b, last = false) => `<p style="${P}${last ? ';margin:0' : ''}">${esc(b).replace(/\n/g, '<br>')}</p>`;
  const utm = (url, content) => { const u = new URL(url); u.searchParams.set('utm_source', 'email'); u.searchParams.set('utm_medium', 'campaign'); u.searchParams.set('utm_content', content); return u.toString(); };
  const href = (url) => esc(link(url));
  let box = '';
  if (boxAt >= 0) {
    const [title, ...items] = blocks[boxAt].split('\n');
    const word = String(button?.word || '').trim().slice(0, 30);
    const fill = String(button?.fill || '').slice(0, 500);
    const mailto = from && word ? `mailto:${from}?subject=${encodeURIComponent(`${word} - ${subject}`)}&body=${encodeURIComponent(fill ? `${word}\n\n${fill}` : word)}` : null;
    box = `<tr><td style="padding:6px 24px"><table width="100%" cellpadding="0" cellspacing="0" style="background:#111;border-radius:16px"><tr><td style="padding:24px 24px 20px">
<div style="font-size:18px;font-weight:700;color:#f9f4ee;margin:0 0 10px">${esc(title)}</div>
<table cellpadding="0" cellspacing="0" style="margin:0 0 16px">${items.map((i) => `<tr><td valign="top" style="font-size:15px;color:#25D366;font-weight:700;padding:4px 10px 4px 0">&#10003;</td><td style="font-size:15px;line-height:1.5;color:#f9f4ee;padding:4px 0">${esc(i.replace(/^\s*-\s+/, ''))}</td></tr>`).join('')}</table>
${mailto ? `<a href="${esc(mailto)}" style="display:block;text-align:center;background:#f9f4ee;color:#111;text-decoration:none;font-size:17px;font-weight:700;padding:16px 20px;border-radius:999px">Responder ${esc(word)} &rarr;</a>` : ''}
</td></tr></table></td></tr>`;
  }
  const badge = ([name, url]) => `<a href="${href(url)}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-size:14px;font-weight:600;padding:12px 22px;border-radius:999px">${name}</a>`;
  return `<!doctype html><html lang="es"><body style="margin:0;background:#f9f4ee;font-family:'Space Grotesk',Helvetica,Arial,sans-serif;color:#111">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f9f4ee;padding:32px 0"><tr><td align="center">
<table width="460" cellpadding="0" cellspacing="0" style="width:100%;max-width:460px;background:#fff;border:1.5px solid rgba(17,17,17,.12);border-radius:20px;overflow:hidden">
<tr><td style="padding:24px 32px 0"><a href="${href(utm(SITE, 'logo'))}" style="text-decoration:none;color:#111;font-size:24px;font-weight:700;letter-spacing:-0.03em">casa-libre<span style="font-style:italic">.py</span></a></td></tr>
<tr><td style="padding:16px 32px 0">${greeting ? para(greeting) : ''}
${headline ? `<div style="font-size:20px;line-height:1.35;font-weight:700;letter-spacing:-0.02em;margin:0 0 14px">${esc(headline).replace(/\n/g, '<br>')}</div>` : ''}
${intro.map((b) => para(b)).join('\n')}</td></tr>
${box}
${after.length ? `<tr><td style="padding:16px 32px 24px">${after.map((b, i) => para(b, i === after.length - 1)).join('\n')}</td></tr>` : ''}
<tr><td align="center" style="padding:20px 24px 26px;border-top:1px solid rgba(17,17,17,.08)"><div style="font-size:13px;color:rgba(17,17,17,.6);margin-bottom:12px">También en la app</div>
<table cellpadding="0" cellspacing="0" style="margin:0 auto"><tr><td>${badge(APPS[0])}</td><td style="width:12px">&nbsp;</td><td>${badge(APPS[1])}</td></tr></table></td></tr>
</table>
<div style="font-family:'IBM Plex Mono',monospace;font-size:11px;color:rgba(17,17,17,.5);margin-top:16px">Casa-Libre, Paraguay &middot; <a href="${href(utm(SITE, 'footer'))}" style="color:rgba(17,17,17,.5)">casa-libre.com.py</a></div>
</td></tr></table>${pixel}</body></html>`;
}
