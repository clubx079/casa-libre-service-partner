#!/usr/bin/env node
// Add ONE workspace (and its owner login) to the Lead Finder DB (LEADFINDER_DB_URL / LEADFINDER_DB_SECRET_KEY). Nothing else is read or changed; if a
// workspace with that uuid already exists it is left as it is.
//
//   node scripts/add-workspace.js --uuid <uuid> --name "Airosofts" --quota 0 --email admin@example.com --password '...'
//
// --quota 0 = no daily lead limit. Needs ENCRYPTION_KEY (same as the app) so the admin portal can show the login.
import '../src/config.js';
import { config } from '../src/config.js';
import { connect, disconnect } from '../src/db.js';
import { seedWorkspace } from '../src/app.js';

const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const env = {
  SEED_WORKSPACE_UUID: flag('uuid') || process.env.SEED_WORKSPACE_UUID,
  SEED_WORKSPACE_NAME: flag('name') || process.env.SEED_WORKSPACE_NAME,
  SEED_WORKSPACE_DAILY_QUOTA: flag('quota') ?? process.env.SEED_WORKSPACE_DAILY_QUOTA,
  SEED_WORKSPACE_EMAIL: flag('email') || process.env.SEED_WORKSPACE_EMAIL,
  SEED_WORKSPACE_PASSWORD: flag('password') || process.env.SEED_WORKSPACE_PASSWORD,
};
if (!env.SEED_WORKSPACE_UUID) { console.error('usage: node scripts/add-workspace.js --uuid <uuid> --name <name> --quota 0 --email <email> --password <password>'); process.exit(1); }
if (!config.encryptionKey) { console.error('ENCRYPTION_KEY is missing (use the same one as the app)'); process.exit(1); }

try {
  await connect();
  const r = await seedWorkspace(env);
  console.log(r ? `workspace ${r.uuid}: ${r.created ? 'added' : 'already there'}; owner login ${r.ownerAdded ? 'added' : 'unchanged'}` : 'nothing done');
} catch (e) {
  console.error(String(e.message || e));
  process.exitCode = 1;
} finally {
  await disconnect();
}
