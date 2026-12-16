import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import { appleConf, appleToken, findPerson, checkOnce, tick, testerStatus, PERSON, APP_ID, BUNDLE_ID } from '../src/appleTester.js';
import { clearKvMemory } from '../src/kv.js';

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const env = { APPLE_TESTER_KEY: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64'), APPLE_TESTER_KEY_ID: 'KID', APPLE_TESTER_ISSUER_ID: 'ISS' };
const conf = appleConf(env);
const user = (username, firstName = 'Roland', lastName = 'Lallier') => ({ attributes: { username, firstName, lastName } });
const staff = [user('omar@airosofts.com', 'Omar', 'X'), user('admin@airosofts.com', 'Admin', 'X')];

function apple({ users = staff, testers = [], bundleId = BUNDLE_ID, fail = null } = {}) {
  const calls = [];
  const f = async (url, { method, body }) => {
    const path = url.split('/v1/')[1]; calls.push(`${method} ${path.split('?')[0]}`);
    const ok = (data) => ({ ok: true, status: 200, json: async () => ({ data }) });
    if (fail) return { ok: false, status: fail, json: async () => ({ errors: [{ detail: 'no' }] }) };
    if (path.startsWith('users')) return ok(users);
    if (path === `apps/${APP_ID}`) return ok({ attributes: { bundleId } });
    if (path.includes('/betaGroups')) return ok([{ id: 'ext', attributes: {} }, { id: 'int', attributes: { isInternalGroup: true } }]);
    if (method === 'POST') { const d = JSON.parse(body).data; expect(d.relationships.betaGroups.data).toEqual([{ type: 'betaGroups', id: 'int' }]); testers.push({ attributes: { email: d.attributes.email } }); return ok({}); }
    return ok(testers);
  };
  return { f, calls, testers };
}

describe('apple tester job', () => {
  beforeEach(() => clearKvMemory());

  it('is off without all three settings', async () => {
    expect(appleConf({ ...env, APPLE_TESTER_KEY_ID: '' })).toBe(null);
    expect(await tick({ conf: null })).toBe(null);
  });
  it('signs a token Apple can check', () => {
    const [h, p, s] = appleToken(conf).split('.');
    expect(crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'))).toBe(true);
    const c = JSON.parse(Buffer.from(p, 'base64url')); expect(c.exp - c.iat).toBeLessThanOrEqual(1200);
  });
  it('finds Roland by email or by full name, never somebody else', () => {
    expect(findPerson(staff)).toBe(null);
    expect(findPerson([...staff, user('Roland@Ableman.co', 'R', '')])).toBeTruthy();
    expect(findPerson([...staff, user('rl@icloud.com')])).toBeTruthy();
    expect(findPerson([user('roland@other.com', 'Roland', 'Smith')])).toBe(null);
  });
  it('waits and changes nothing while the invite is open', async () => {
    const a = apple();
    expect((await tick({ conf, fetchImpl: a.f })).status).toBe('waiting');
    expect(a.calls).toEqual(['GET users']);
  });
  it('adds Roland once, then never calls Apple again', async () => {
    const a = apple({ users: [...staff, user(PERSON)] });
    expect(await tick({ conf, fetchImpl: a.f })).toMatchObject({ status: 'added', acceptedAs: PERSON });
    expect(a.testers).toHaveLength(1);
    const n = a.calls.length; await tick({ conf, fetchImpl: a.f }); expect(a.calls).toHaveLength(n);
    expect((await testerStatus()).status).toBe('added');
  });
  it('does not add twice when Roland is already a tester', async () => {
    const a = apple({ users: [user(PERSON)], testers: [{ attributes: { email: PERSON } }] });
    expect((await checkOnce(conf, a.f)).status).toBe('added');
    expect(a.calls.some((c) => c.startsWith('POST'))).toBe(false);
  });
  it('refuses any other app', async () => {
    const a = apple({ users: [user(PERSON)], bundleId: 'com.airosofts.casalibre' });
    await expect(checkOnce(conf, a.f)).rejects.toThrow('not the test app');
    expect(a.calls.some((c) => c.startsWith('POST'))).toBe(false);
  });
  it('keeps trying after an error at Apple', async () => {
    expect(await tick({ conf, fetchImpl: apple({ fail: 401 }).f })).toMatchObject({ status: 'waiting', error: expect.stringContaining('401') });
    expect((await tick({ conf, fetchImpl: apple({ users: [user(PERSON)] }).f })).status).toBe('added');
  });
});
