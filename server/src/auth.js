import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { col } from './db.js';

// ---------- secrets ----------

function key() {
  if (!/^[0-9a-f]{64}$/i.test(config.encryptionKey)) throw new Error('ENCRYPTION_KEY must be 64 hex characters');
  return Buffer.from(config.encryptionKey, 'hex');
}

/** AES-256-GCM so the admin can view generated workspace passwords later. */
export function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}

export function decrypt(blob) {
  if (!blob) return null;
  const [iv, tag, data] = blob.split('.').map((s) => Buffer.from(s, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

export const hashPassword = (p) => bcrypt.hash(p, 10);
export const checkPassword = (p, hash) => bcrypt.compare(p, hash || '');

/** Readable random password: no look-alike characters. */
export function generatePassword(length = 14) {
  const chars = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(length);
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

export const normalizeEmail = (e) => String(e || '').trim().toLowerCase();

// ---------- tokens ----------

export function signToken(payload) {
  return jwt.sign(payload, config.jwtSecret, { expiresIn: '7d' });
}

function readToken(req) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) return h.slice(7);
  // EventSource and file downloads can't send headers, so they pass ?token=
  return typeof req.query.token === 'string' ? req.query.token : null;
}

async function resolve(req) {
  const token = readToken(req);
  if (!token) return null;
  let p;
  try { p = jwt.verify(token, config.jwtSecret); } catch { return null; }
  if (p.kind === 'admin') {
    const admin = await col('admins').findOne({ email: p.email });
    return admin ? { kind: 'admin', email: admin.email } : null;
  }
  // Users are re-checked on every request so removed users lose access immediately.
  const user = await col('users').findOne({ id: p.sub });
  if (!user) return null;
  return { kind: 'user', id: user.id, email: user.email, role: user.role, workspaceUuid: user.workspaceUuid, name: user.name || null };
}

export function requireAdmin(req, res, next) {
  resolve(req).then((who) => {
    if (who?.kind !== 'admin') return res.status(401).json({ error: 'Admin login required' });
    req.who = who;
    next();
  }).catch(next);
}

/** Workspace routes: the workspace's own users, or a super admin. */
export function requireWorkspace(req, res, next) {
  resolve(req).then(async (who) => {
    if (!who) return res.status(401).json({ error: 'Login required' });
    const ws = await col('workspaces').findOne({ uuid: req.params.uuid });
    if (!ws) return res.status(404).json({ error: 'Workspace not found' });
    if (who.kind !== 'admin' && who.workspaceUuid !== ws.uuid) return res.status(403).json({ error: 'No access to this workspace' });
    req.who = who;
    req.workspace = ws;
    next();
  }).catch(next);
}

export function requireOwner(req, res, next) {
  if (req.who?.kind === 'admin' || req.who?.role === 'owner') return next();
  return res.status(403).json({ error: 'Only the workspace owner can do this' });
}

export { resolve as currentUser };
