// Our own sending: one connection per workspace, set on the Deliverability and rules page.
//   relay  - Google Workspace SMTP relay (smtp-relay.gmail.com:587, STARTTLS, allowed by our server IP). Sends as
//            any inbox of the Workspace, no password.
//   smtp   - any SMTP login (e.g. a Gmail/Workspace app password): host, port, user, password.
//   resend - Resend HTTP API: API key + a verified from address.
//   gmail  - Gmail API through the workspace's Google service account (domain-wide delegation): the mail is made
//            inside the inbox's own Gmail like Instantly does, no SMTP and no server IP (see ./gmail.js).
// Secrets are stored encrypted (auth.js encrypt) and never sent back to the browser.
import nodemailer from 'nodemailer';
import { encrypt, decrypt } from '../auth.js';
import { assertNotLocalSafe } from '../localSafe.js';
import { sendViaGmail } from './gmail.js';

export const TRANSPORTS = ['relay', 'smtp', 'resend'];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const isEmail = (s) => EMAIL.test(String(s || '').trim());

/** Validate the form; keep the stored secret when the field is left empty. Returns { value, errors }. */
export function cleanConnection(input = {}, current = null) {
  const errors = [];
  const type = TRANSPORTS.includes(input.type) ? input.type : null;
  if (!type) errors.push('Pick how to send: Google Workspace relay, SMTP login or Resend.');
  const out = { type, updatedAt: new Date().toISOString() };
  if (type === 'relay') {
    out.host = String(input.host || 'smtp-relay.gmail.com').trim();
    out.port = Number(input.port) || 587;
    out.heloName = String(input.heloName || '').trim() || null;
  }
  if (type === 'smtp') {
    out.host = String(input.host || '').trim();
    out.port = Number(input.port) || 587;
    out.user = String(input.user || '').trim();
    if (!out.host) errors.push('SMTP host is required.');
    if (!out.user) errors.push('SMTP user is required.');
    const pass = String(input.password || '');
    out.passwordEnc = pass ? encrypt(pass) : current?.type === 'smtp' ? current.passwordEnc : null;
    if (!out.passwordEnc) errors.push('SMTP password is required.');
  }
  if (type === 'resend') {
    const key = String(input.apiKey || '').trim();
    out.apiKeyEnc = key ? encrypt(key) : current?.type === 'resend' ? current.apiKeyEnc : null;
    if (!out.apiKeyEnc) errors.push('Resend API key is required.');
    out.from = String(input.from || '').trim();
    if (!isEmail(out.from)) errors.push('Resend needs a from address on a domain verified in Resend.');
  }
  if (type !== 'resend' && input.from) out.from = String(input.from).trim();
  return { value: out, errors };
}

/** What the browser may see. */
export function publicConnection(c) {
  if (!c?.type) return null;
  const { passwordEnc, apiKeyEnc, ...rest } = c;
  return { ...rest, hasPassword: Boolean(passwordEnc), hasApiKey: Boolean(apiKeyEnc) };
}

let transportFactory = (opts) => nodemailer.createTransport(opts);
let fetchImpl = null;
export const setMailerDeps = ({ createTransport, fetch: f } = {}) => { if (createTransport) transportFactory = createTransport; if (f !== undefined) fetchImpl = f; };

/**
 * Send one email. msg: { from, to: [..], replyTo, subject, html, text, headers }
 * relay/smtp send as msg.from (the inbox); resend sends as the connection's from address with the inbox in the name.
 */
export async function sendMail(conn, msg) {
  assertNotLocalSafe('sending email');
  if (!conn?.type) throw new Error('No sending connection set (Deliverability and rules > Reply forwarding).');
  const to = (Array.isArray(msg.to) ? msg.to : [msg.to]).filter(Boolean);
  if (!to.length) throw new Error('No recipient.');
  if (conn.type === 'resend') {
    const res = await (fetchImpl || fetch)('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${decrypt(conn.apiKeyEnc)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: msg.fromName ? `${msg.fromName} <${conn.from}>` : conn.from, to, reply_to: msg.replyTo || undefined, subject: msg.subject, html: msg.html, text: msg.text, headers: msg.headers }),
      signal: AbortSignal.timeout(20000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Resend: ${body.message || body.error || res.status}`);
    return { id: body.id || null, via: 'resend' };
  }
  if (conn.type === 'gmail') {
    if (!conn.clientEmail || !conn.privateKeyEnc) throw new Error('Gmail sending needs the workspace\'s Google service account (Connected apps > Sending system).');
    return sendViaGmail(conn, { ...msg, to }, msg.from, { fetchImpl: fetchImpl || fetch });
  }
  const opts = conn.type === 'relay'
    ? { host: conn.host || 'smtp-relay.gmail.com', port: conn.port || 587, secure: false, requireTLS: true, name: conn.heloName || undefined }
    : { host: conn.host, port: conn.port || 587, secure: Number(conn.port) === 465, requireTLS: Number(conn.port) !== 465, auth: { user: conn.user, pass: decrypt(conn.passwordEnc) } };
  const t = transportFactory({ ...opts, connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000 });
  const from = conn.type === 'smtp' && conn.from ? conn.from : msg.from;
  const info = await t.sendMail({ from: msg.fromName ? { name: msg.fromName, address: from } : from, to, replyTo: msg.replyTo || undefined, subject: msg.subject, html: msg.html, text: msg.text, headers: msg.headers });
  return { id: info?.messageId || null, via: conn.type };
}
