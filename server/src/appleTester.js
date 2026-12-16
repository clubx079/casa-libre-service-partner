// Small one-person job: every 10 minutes it asks Apple whether Roland accepted the invite to the Airosofts Apple
// account. Once they did, it adds them to the internal testers of the app "Casa-Libre Test"; Apple then emails them the
// TestFlight invite by itself. After that the job is finished for good (kept in the database, also after a deploy).
//
// It can only ever do that one thing: the app and the person are fixed here, not settings, and the only change it makes
// at Apple is that single "add tester" call. Without the three APPLE_TESTER_* settings it does nothing.
// Delete this file, its lines in index.js / app.js and the three settings once Roland is added.
import crypto from 'node:crypto';
import { kvGet, kvSet } from './kv.js';

export const APP_ID = '6848320248'; // Casa-Libre Test (com.airosofts.casalibre.test)
export const BUNDLE_ID = 'com.airosofts.casalibre.test';
export const PERSON = 'roland@ableman.co';
const EVERY_MS = 10 * 60 * 1000;
const KEY = 'apple-tester:roland';
const API = 'https://api.appstoreconnect.apple.com/v1/';
const st = { timer: null, busy: false };

/** The Apple key from the settings (APPLE_TESTER_KEY = the .p8 file in base64), or null. */
export function appleConf(env = process.env) {
  const [key, keyId, issuer] = ['APPLE_TESTER_KEY', 'APPLE_TESTER_KEY_ID', 'APPLE_TESTER_ISSUER_ID'].map((k) => String(env[k] || '').trim());
  return key && keyId && issuer ? { pem: Buffer.from(key, 'base64').toString('utf8'), keyId, issuer } : null;
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
export function appleToken(c, now = Date.now()) {
  const t = Math.floor(now / 1000) - 30; // a little in the past: Apple refuses a token from a clock that runs ahead
  const head = `${b64({ alg: 'ES256', kid: c.keyId, typ: 'JWT' })}.${b64({ iss: c.issuer, iat: t, exp: t + 600, aud: 'appstoreconnect-v1' })}`;
  return `${head}.${crypto.sign('sha256', Buffer.from(head), { key: c.pem, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

/** Roland among the members of the Apple account: by email, or by name when they accepted with another Apple ID. */
export function findPerson(users) {
  const email = (u) => String(u.attributes?.username || '').toLowerCase();
  return users.find((u) => email(u) === PERSON)
    || users.find((u) => !email(u).endsWith('@airosofts.com') && /\broland\b/i.test(u.attributes?.firstName || '') && /\blallier\b/i.test(u.attributes?.lastName || ''))
    || null;
}

/** One check. Returns { status: 'waiting' | 'added', ... }. */
export async function checkOnce(c, fetchImpl = fetch) {
  const token = appleToken(c);
  const call = async (method, path, body) => {
    const r = await fetchImpl(API + path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Apple ${method} ${path.split('?')[0]} ${r.status}: ${(j.errors || []).map((e) => e.detail || e.title).join(' ').slice(0, 300)}`);
    return j;
  };
  const person = findPerson((await call('GET', 'users?limit=200')).data || []);
  if (!person) return { status: 'waiting' };
  const { username, firstName, lastName } = person.attributes;
  const app = (await call('GET', `apps/${APP_ID}`)).data;
  if (app?.attributes?.bundleId !== BUNDLE_ID) throw new Error('not the test app, nothing done');
  const group = ((await call('GET', `apps/${APP_ID}/betaGroups?limit=50`)).data || []).find((g) => g.attributes?.isInternalGroup);
  if (!group) throw new Error('the internal testers group is missing');
  const isIn = async () => ((await call('GET', `betaGroups/${group.id}/betaTesters?limit=200`)).data || []).some((t) => String(t.attributes?.email || '').toLowerCase() === username.toLowerCase());
  if (!await isIn()) {
    await call('POST', 'betaTesters', { data: { type: 'betaTesters', attributes: { email: username, firstName, lastName }, relationships: { betaGroups: { data: [{ type: 'betaGroups', id: group.id }] } } } });
    if (!await isIn()) throw new Error('Apple took the tester but does not list them yet');
  }
  return { status: 'added', acceptedAs: username };
}

/** What the job last saw (for the admin status call). */
export async function testerStatus() {
  return { ready: Boolean(appleConf()), running: Boolean(st.timer), everyMinutes: EVERY_MS / 60000, ...((await kvGet(KEY)) || { status: 'not checked yet' }) };
}

export async function tick({ conf = appleConf(), fetchImpl = fetch, now = new Date() } = {}) {
  if (!conf || st.busy) return null;
  st.busy = true;
  try {
    const before = (await kvGet(KEY)) || {};
    if (before.status === 'added') { stopAppleTester(); return before; }
    let next;
    try { next = { ...(await checkOnce(conf, fetchImpl)), error: null }; } catch (e) { next = { status: 'waiting', error: e.message }; }
    next.checkedAt = now.toISOString();
    if (next.status === 'added') next.addedAt = next.checkedAt;
    await kvSet(KEY, next, 'apple tester job');
    if (next.status !== before.status || next.error !== before.error) console.log('Apple tester job:', next.status, next.error || '');
    if (next.status === 'added') stopAppleTester();
    return next;
  } catch (e) { console.error('Apple tester job:', e.message); return null; } finally { st.busy = false; }
}

export function startAppleTester() {
  if (st.timer) return true;
  if (!appleConf()) return false;
  st.timer = setInterval(() => { tick(); }, EVERY_MS);
  st.timer.unref?.();
  tick();
  return true;
}
export function stopAppleTester() { clearInterval(st.timer); st.timer = null; }
