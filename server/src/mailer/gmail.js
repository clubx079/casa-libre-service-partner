// Send through Gmail itself (Gmail API), like Instantly does: the mail is created inside the inbox's own Gmail
// account, lands in its Sent folder and carries no server IP. Our server never connects to SMTP.
//
// How Google allows it: one Google Cloud service account per workspace, with domain-wide delegation in each
// Google Workspace Admin console (Security > API controls > Domain-wide delegation) for its client ID and the
// single scope https://www.googleapis.com/auth/gmail.send. For each inbox we ask Google for a one-hour access
// token "as" that inbox (JWT bearer grant with sub = inbox), then call users.messages.send with the raw MIME.
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { encrypt, decrypt } from '../auth.js';

export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Validate a service-account JSON key file (string or object). The private key is stored encrypted. */
export function cleanServiceAccount(input) {
  const errors = [];
  let j = input;
  if (typeof input === 'string') { try { j = JSON.parse(input); } catch { j = null; } }
  if (!j || typeof j !== 'object') return { value: null, errors: ['Paste the whole JSON key file of the Google service account.'] };
  if (j.type !== 'service_account') errors.push('This is not a service-account key (its "type" must be "service_account").');
  const clientEmail = String(j.client_email || '').trim();
  const clientId = String(j.client_id || '').trim();
  const privateKey = String(j.private_key || '');
  if (!EMAIL.test(clientEmail)) errors.push('The key has no client_email.');
  if (!/^\d{10,}$/.test(clientId)) errors.push('The key has no client_id (needed for domain-wide delegation).');
  if (!/-----BEGIN (RSA )?PRIVATE KEY-----/.test(privateKey)) errors.push('The key has no private_key.');
  else { try { crypto.createPrivateKey(privateKey); } catch { errors.push('The private_key can not be read.'); } }
  if (errors.length) return { value: null, errors };
  return { value: { clientEmail, clientId, projectId: String(j.project_id || '') || null, privateKeyEnc: encrypt(privateKey), keyId: String(j.private_key_id || '') || null }, errors: [] };
}

/** What may be shown: never the key. */
export const publicServiceAccount = (a) => (a?.clientEmail ? { clientEmail: a.clientEmail, clientId: a.clientId, projectId: a.projectId || null, keyId: a.keyId ? `${a.keyId.slice(0, 8)}…` : null, scope: GMAIL_SCOPE, updatedAt: a.updatedAt || null, updatedBy: a.updatedBy || null } : null);

const tokens = new Map(); // `${clientEmail}|${inbox}` -> { token, exp }
export const _resetGmailTokens = () => tokens.clear();

function googleRefusal(status, body, inbox, clientId) {
  const code = body?.error || '';
  if (code === 'unauthorized_client' || code === 'access_denied') {
    return `Google refused to let the service account send as ${inbox}. In that Google Workspace's Admin console open Security > API controls > Domain-wide delegation, add client ID ${clientId} with the scope ${GMAIL_SCOPE}, then wait a few minutes.`;
  }
  if (code === 'invalid_grant') return `Google refused the sign-in for ${inbox}: ${body?.error_description || 'invalid grant'} (is it a real user of that Workspace, and is the Gmail API enabled in the service account's Google Cloud project?).`;
  return `Google sign-in for ${inbox} failed (${status}): ${body?.error_description || code || 'no detail'}.`;
}

/** One-hour access token to send as `inbox`. Cached until five minutes before it ends. */
export async function gmailAccessToken(conn, inbox, { fetchImpl = fetch, now = Date.now() } = {}) {
  const key = `${conn.clientEmail}|${inbox}`;
  const hit = tokens.get(key);
  if (hit && hit.exp - 300_000 > now) return hit.token;
  const iat = Math.floor(now / 1000);
  const assertion = jwt.sign({ iss: conn.clientEmail, sub: inbox, scope: GMAIL_SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 }, decrypt(conn.privateKeyEnc), { algorithm: 'RS256' });
  const res = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
    signal: AbortSignal.timeout(15000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw Object.assign(new Error(googleRefusal(res.status, body, inbox, conn.clientId)), { code: 'gmail_auth' });
  tokens.set(key, { token: body.access_token, exp: now + (Number(body.expires_in) || 3600) * 1000 });
  return body.access_token;
}

/** Build the raw RFC 822 message (base64url) the Gmail API expects. */
export async function rawMessage(msg, from) {
  const domain = from.split('@')[1] || 'localhost';
  const messageId = `<${crypto.randomUUID()}@${domain}>`;
  const mail = new MailComposer({
    from: msg.fromName ? { name: msg.fromName, address: from } : from,
    to: msg.to, replyTo: msg.replyTo || undefined, subject: msg.subject, text: msg.text, html: msg.html, headers: msg.headers, messageId,
  });
  const buf = await mail.compile().build();
  return { raw: buf.toString('base64url'), messageId };
}

/** Send one email as msg.from through its own Gmail. Returns { id: Message-ID, gmailId, threadId, via: 'gmail' }. */
export async function sendViaGmail(conn, msg, from, { fetchImpl = fetch } = {}) {
  const token = await gmailAccessToken(conn, from, { fetchImpl });
  const { raw, messageId } = await rawMessage(msg, from);
  const res = await fetchImpl(SEND_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw }),
    signal: AbortSignal.timeout(20000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) tokens.delete(`${conn.clientEmail}|${from}`);
    throw Object.assign(new Error(`Gmail refused the email from ${from} (${res.status}): ${body?.error?.message || 'no detail'}.`), { code: 'gmail_send' });
  }
  return { id: messageId, gmailId: body.id || null, threadId: body.threadId || null, via: 'gmail' };
}
