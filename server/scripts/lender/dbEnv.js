// Lead Finder DB credentials for command-line scripts: LEADFINDER_DB_URL / LEADFINDER_DB_SECRET_KEY from an env file
// (--env-file, default ~/.secrets/leadfinder-db.env), else from the environment (server/.env). Never printed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_ENV_FILE = path.join(os.homedir(), '.secrets', 'leadfinder-db.env');

export function parseEnvFile(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

/** { env, from } where env has the two DB settings (or is empty when none were found). */
export function dbEnv(file = null) {
  const f = file || DEFAULT_ENV_FILE;
  if (fs.existsSync(f)) {
    const e = parseEnvFile(fs.readFileSync(f, 'utf8'));
    if (e.LEADFINDER_DB_URL && e.LEADFINDER_DB_SECRET_KEY) return { env: { LEADFINDER_DB_URL: e.LEADFINDER_DB_URL, LEADFINDER_DB_SECRET_KEY: e.LEADFINDER_DB_SECRET_KEY }, from: f };
  }
  if (file) return { env: {}, from: null };
  return { env: process.env, from: process.env.LEADFINDER_DB_URL ? 'environment' : null };
}
