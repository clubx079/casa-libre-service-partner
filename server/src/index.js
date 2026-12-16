import { config } from './config.js';
import { connect, jobsRepo } from './db.js';
import { createApp, seedAdmin, seedWorkspace } from './app.js';
import { closeBrowser } from './browser.js';
import { probeLlm } from './enrich/people.js';
import { ensureStarted, stopSearchHelper } from './searchHelper.js';
import { noteProcessProblem } from './jobs.js';
import { startScheduler, stopScheduler } from './lender/schedule/index.js';
import { startAppleTester, stopAppleTester } from './appleTester.js';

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
await jobsRepo.markInterrupted();
await seedAdmin();
await seedWorkspace();
probeLlm();
const helper = !config.freeSearch ? Promise.resolve() : ensureStarted().then((ok) => console.log(ok ? 'Free LinkedIn search helper running' : 'Free LinkedIn search helper not installed (run: npm run setup:search)'));

const server = createApp().listen(config.port, config.host, () => console.log(`LeadGen on http://${config.host}:${config.port}`));

// Daily lead schedule (Lender runs page): runs inside this server, no outside cron needed. LEAD_SCHEDULER=off turns it off.
// It starts after the free search helper (owner search needs it), or after a minute without it.
Promise.race([helper.catch(() => {}), new Promise((r) => setTimeout(r, 60000))]).then(() => { if (startScheduler()) console.log('Daily lead schedule running'); });

// Adds Roland to the Casa-Libre Test testers once they accepted Apple's invite, then stops for good (src/appleTester.js).
if (startAppleTester()) console.log('Apple tester job running');

const shutdown = async () => { stopScheduler(); stopAppleTester(); server.close(); stopSearchHelper(); await closeBrowser(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
