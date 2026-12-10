import { Resolver } from 'node:dns/promises';
import net from 'node:net';
import crypto from 'node:crypto';
import { config } from './config.js';

const resolver = new Resolver({ timeout: 5000, tries: 2 });
const mxCache = new Map();
const domainCache = new Map(); // domain -> { catchAll, reachable }
let port25Blocked = null;

export async function getMx(domain) {
  if (!mxCache.has(domain)) {
    mxCache.set(domain, resolver.resolveMx(domain)
      .then((r) => r.sort((a, b) => a.priority - b.priority).map((x) => x.exchange).filter(Boolean))
      .catch(() => []));
  }
  return mxCache.get(domain);
}

// One SMTP session: HELO, MAIL FROM, then RCPT TO for each address. Returns code per address.
function smtpProbe(host, addresses, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const results = {};
    const socket = net.connect(25, host);
    let buf = '';
    let step = 0;
    let idx = 0;
    const done = (err) => { socket.destroy(); resolve({ results, err }); };
    socket.setTimeout(timeoutMs, () => done('timeout'));
    // Hard deadline too: tarpitting servers trickle bytes to defeat idle timeouts.
    const deadline = setTimeout(() => done('deadline'), timeoutMs * 2);
    socket.on('close', () => clearTimeout(deadline));
    socket.on('error', (e) => done(e.code || e.message));
    const send = (line) => socket.write(line + '\r\n');
    socket.on('data', (chunk) => {
      buf += chunk.toString();
      // Wait for the final line of a (possibly multi-line) reply: "250 ..." not "250-..."
      const lines = buf.split('\r\n').filter(Boolean);
      const last = lines[lines.length - 1];
      if (!last || !/^\d{3} /.test(last) || !buf.endsWith('\r\n')) return;
      const code = Number(last.slice(0, 3));
      const text = lines.join(' ');
      buf = '';
      if (step === 0) { if (code !== 220) return done('banner ' + code); step = 1; send(`EHLO ${config.smtpHelo}`); return; }
      if (step === 1) { if (code !== 250) return done('ehlo ' + code); step = 2; send(`MAIL FROM:<${config.smtpFrom}>`); return; }
      if (step === 2) { if (code !== 250) return done('mailfrom ' + code); step = 3; send(`RCPT TO:<${addresses[idx]}>`); return; }
      if (step === 3) {
        results[addresses[idx]] = { code, text };
        idx += 1;
        if (idx < addresses.length) send(`RCPT TO:<${addresses[idx]}>`);
        else { send('QUIT'); done(null); }
      }
    });
  });
}

async function checkPort25() {
  if (port25Blocked !== null) return !port25Blocked;
  const ok = await new Promise((resolve) => {
    const s = net.connect(25, 'gmail-smtp-in.l.google.com');
    s.setTimeout(7000, () => { s.destroy(); resolve(false); });
    s.on('data', () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
  });
  port25Blocked = !ok;
  return ok;
}

/**
 * Verify candidate addresses that share one domain.
 * status per email: 'valid' | 'invalid' | 'catch-all' | 'unknown' | 'no-mx'
 */
const VERIFY_BUDGET_MS = 25000;

export async function verifyEmails(domain, emails) {
  const fallback = Object.fromEntries(emails.map((e) => [e, 'unknown']));
  let timer;
  const cap = new Promise((r) => { timer = setTimeout(() => r(fallback), VERIFY_BUDGET_MS); });
  return Promise.race([verifyEmailsInner(domain, emails), cap]).finally(() => clearTimeout(timer));
}

async function verifyEmailsInner(domain, emails) {
  const out = Object.fromEntries(emails.map((e) => [e, 'unknown']));
  const mx = await getMx(domain);
  if (!mx.length) { for (const e of emails) out[e] = 'no-mx'; return out; }
  if (!config.smtpVerify || !(await checkPort25())) return out;

  const random = `zz${crypto.randomBytes(5).toString('hex')}@${domain}`;
  const probeList = [random, ...emails];
  let res = null;
  for (const host of mx.slice(0, 2)) {
    res = await smtpProbe(host, probeList);
    if (Object.keys(res.results).length) break;
  }
  const codes = res?.results || {};
  const ok = (r) => r && r.code >= 250 && r.code < 260;
  // Rejections about our IP/reputation say nothing about the mailbox.
  const policy = (r) => r && (/\b5\.7\.\d+\b/.test(r.text) || /block|spamhaus|blacklist|blocklist|policy|reputation|PBL|denied|not permitted|relay/i.test(r.text));
  const catchAll = ok(codes[random]);
  domainCache.set(domain, { catchAll });
  for (const e of emails) {
    const r = codes[e];
    if (!r || policy(r) || policy(codes[random])) out[e] = 'unknown';
    else if (ok(r)) out[e] = catchAll ? 'catch-all' : 'valid';
    else if (r.code >= 550 && r.code <= 553) out[e] = 'invalid';
    else out[e] = 'unknown'; // 4xx greylisting etc.
  }
  return out;
}

export function isCatchAll(domain) {
  return domainCache.get(domain)?.catchAll ?? null;
}
