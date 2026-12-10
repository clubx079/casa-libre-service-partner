import dotenv from 'dotenv';
// .env wins over variables already set on this PC (a stale machine-wide ANTHROPIC_API_KEY shadowed the project key on 2026-12-10).
// Never under the tests: they must not reach real services (DB, Claude, Grok) with the real keys.
if (!process.env.VITEST) dotenv.config({ override: true, quiet: true });
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const int = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v != null ? Number(v) : d);

export const config = {
  port: int(process.env.PORT, 5050),
  host: process.env.HOST || '0.0.0.0',
  dataDir: process.env.DATA_DIR || path.join(root, 'data'),

  // Database and auth
  mongoUri: process.env.MONGO_URI || 'mongodb://127.0.0.1:27019/leadgen',
  jwtSecret: process.env.JWT_SECRET || '',
  encryptionKey: process.env.ENCRYPTION_KEY || '', // 64 hex chars (32 bytes) for AES-256-GCM
  adminEmail: process.env.ADMIN_EMAIL || '',
  adminPassword: process.env.ADMIN_PASSWORD || '',
  quotaTimeZone: process.env.QUOTA_TIME_ZONE || 'Europe/Berlin',
  defaultDailyQuota: int(process.env.DEFAULT_DAILY_QUOTA, 500),
  clientDist: path.resolve(root, '..', 'client', 'dist'),

  // Discovery
  mapsTabs: int(process.env.MAPS_TABS, 4),
  headless: process.env.HEADLESS !== 'false',
  googlePlacesKey: process.env.GOOGLE_PLACES_API_KEY || '',

  // Enrichment
  enrichConcurrency: int(process.env.ENRICH_CONCURRENCY, 16),
  maxPagesPerSite: int(process.env.MAX_PAGES_PER_SITE, 6),
  fetchTimeoutMs: int(process.env.FETCH_TIMEOUT_MS, 12000),
  smtpVerify: process.env.SMTP_VERIFY !== 'false',
  smtpFrom: process.env.SMTP_FROM || 'verify@example.org',
  smtpHelo: process.env.SMTP_HELO || 'mail.example.org',

  // Optional people / LinkedIn search providers
  serperKey: process.env.SERPER_API_KEY || '',
  braveKey: process.env.BRAVE_API_KEY || '',
  searxngUrl: process.env.SEARXNG_URL || '',
  // Free LinkedIn search through the local ddgs helper (server/py)
  freeSearch: process.env.FREE_SEARCH !== 'false',
  freeSearchConcurrency: int(process.env.FREE_SEARCH_CONCURRENCY, 4),
  searchHelperPort: int(process.env.SEARCH_HELPER_PORT, 5051),

  // Optional LLM extraction of owner/founder names
  anthropicKey: process.env.ANTHROPIC_API_KEY || '',
  anthropicModel: process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
};

export function capabilities(extra = {}) {
  const free = config.freeSearch && extra.freeSearch;
  return {
    googleMaps: true,
    openStreetMap: true,
    googlePlacesApi: Boolean(config.googlePlacesKey),
    smtpVerify: config.smtpVerify,
    peopleSearch: config.serperKey ? 'serper' : config.braveKey ? 'brave' : config.searxngUrl ? 'searxng' : free ? 'ddgs (free)' : null,
    llm: Boolean(config.anthropicKey) && !extra.llmDisabledReason,
    llmDisabledReason: extra.llmDisabledReason || null,
  };
}
