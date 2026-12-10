import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pLimit from 'p-limit';
import { config } from './config.js';

// Supervises the local Python ddgs search service (free, no API key).

const pyDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'py');
const venvPython = process.platform === 'win32'
  ? path.join(pyDir, '.venv', 'Scripts', 'python.exe')
  : path.join(pyDir, '.venv', 'bin', 'python');

let child = null;
let ready = null;
let stopping = false;
let pausedUntil = 0;
let lastStart = 0;
const limit = pLimit(config.freeSearchConcurrency);

export const freeSearchAvailable = () => fs.existsSync(venvPython);

async function waitHealthy(ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(`http://127.0.0.1:${config.searchHelperPort}/health`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

function start() {
  if (!freeSearchAvailable()) return Promise.resolve(false);
  lastStart = Date.now();
  child = spawn(venvPython, ['-I', path.join(pyDir, 'search_server.py'), String(config.searchHelperPort)], { stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr.on('data', (d) => { const s = String(d).trim(); if (s) console.warn('[search helper]', s.slice(0, 300)); });
  child.on('exit', () => {
    child = null;
    ready = null;
    // Restart automatically unless we're shutting down (at most every 5 seconds).
    if (!stopping) setTimeout(() => { if (!child && !stopping) ensureStarted(); }, Math.max(0, 5000 - (Date.now() - lastStart)));
  });
  return waitHealthy();
}

export function ensureStarted() {
  if (!ready) ready = start();
  return ready;
}

export function stopSearchHelper() {
  stopping = true;
  child?.kill();
}

const MAX_QUEUE_WAIT_MS = 45000;

/** Search the web through ddgs. Returns [{title, url, snippet}] or null when unavailable. */
export function freeSearch(query, max = 8) {
  const queuedAt = Date.now();
  return limit(async () => {
    // Under heavy load, give up instead of stalling the lead (LinkedIn is a bonus field).
    if (Date.now() - queuedAt > MAX_QUEUE_WAIT_MS) return null;
    if (!(await ensureStarted())) return null;
    const wait = pausedUntil - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    try {
      const r = await fetch(`http://127.0.0.1:${config.searchHelperPort}/search?max=${max}&q=${encodeURIComponent(query)}`, { signal: AbortSignal.timeout(30000) });
      const data = await r.json();
      if (!r.ok) {
        // Engines are throttling us: back off for a bit.
        if (/rate|429|202|ratelimit/i.test(data.error || '')) pausedUntil = Date.now() + 20000;
        return null;
      }
      return data;
    } catch {
      return null;
    }
  });
}
