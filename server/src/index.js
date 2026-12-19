import { config } from './config.js';
import { connect, jobsRepo } from './db.js';
import { createApp, seedAdmin, seedWorkspace } from './app.js';
import { closeBrowser } from './browser.js';
import { probeLlm } from './enrich/people.js';
import { ensureStarted, stopSearchHelper } from './searchHelper.js';
import { noteProcessProblem } from './jobs.js';
import { startScheduler, stopScheduler } from './lender/schedule/index.js';
import { startAppleTester, stopAppleTester } from './appleTester.js';
import { localSafe, installLocalSafe } from './localSafe.js';
import { startSendingTick, stopSendingTick } from './connect/sending/tick.js';
import { startWatcher, stopWatcher } from './connect/bus.js';
import { flushAudit } from './connect/audit.js';

// LOCAL_SAFE=1 (a copy on a developer PC with the real DB): no schedule, runs, paid APIs, Instantly writes, mail
// or start-up writes; see src/localSafe.js.
const SAFE = localSafe();
if (SAFE) {
  installLocalSafe();
  Object.assign(config, { anthropicKey: '', serperKey: '', braveKey: '', googlePlacesKey: '', freeSearch: false });
  console.log('LOCAL_SAFE=1: schedule, runs, paid APIs, Instantly writes and sending are blocked; start-up writes skipped');
}

// A stray promise rejection or exception inside a job must not kill the server (and every running job with it):
// log it, record it on the running job, keep serving.
process.on('unhandledRejection', (e) => { console.error('unhandledRejection', e); noteProcessProblem('unhandled rejection', e); });
process.on('uncaughtException', (e) => { console.error('uncaughtException', e); noteProcessProblem('uncaught exception', e); });

const missing = ['jwtSecret', 'encryptionKey'].filter((k) => !config[k]);
if (missing.length) {
  console.error(`Missing settings in server/.env: ${missing.map((k) => ({ jwtSecret: 'JWT_SECRET', encryptionKey: 'ENCRYPTION_KEY' })[k]).join(', ')}`);
  process.exit(1);
}

await connect();
if (!SAFE) {
  await jobsRepo.markInterrupted();
  await seedAdmin();
  await seedWorkspace();
  probeLlm();
}
const helper = SAFE || !config.freeSearch ? Promise.resolve() : ensureStarted().then((ok) => console.log(ok ? 'Free LinkedIn search helper running' : 'Free LinkedIn search helper not installed (run: npm run setup:search)'));

const server = createApp().listen(config.port, config.host, () => console.log(`LeadGen on http://${config.host}:${config.port}`));

// Daily lead schedule (Lender runs page): runs inside this server, no outside cron needed. LEAD_SCHEDULER=off turns it off.
// It starts after the free search helper (owner search needs it), or after a minute without it.
if (!SAFE) Promise.race([helper.catch(() => {}), new Promise((r) => setTimeout(r, 60000))]).then(() => { if (startScheduler()) console.log('Daily lead schedule running'); });

// Adds Roland to the Casa-Libre Test testers once they accepted Apple's invite, then stops for good (src/appleTester.js).
if (!SAFE && startAppleTester()) console.log('Apple tester job running');

// Own sending system: a per-minute tick that sends nothing unless a workspace's master Sending switch is on (default off).
if (startSendingTick()) console.log('Sending tick running (sends only where the master Sending switch is on)');
// Connected apps: watches leads, runs, inboxes and replies while an app listens on /api/connect/v1/events.
startWatcher();

const shutdown = async () => { stopScheduler(); stopAppleTester(); stopSendingTick(); stopWatcher(); await flushAudit().catch(() => {}); server.close(); stopSearchHelper(); await closeBrowser(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
