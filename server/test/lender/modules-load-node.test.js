// The stage modules must load in plain Node, not only under vitest: vitest's transform accepted a duplicate
// import that made Node refuse src/lender/sources/index.js on the live server (Dec 14 top-up run found 0 lenders).
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { STAGE_MODULES } from '../../src/lender/pipeline.js';

const lenderDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/lender');

describe('lender stage modules in plain node', () => {
  it('every stage module imports without error', () => {
    const files = [...new Set(Object.values(STAGE_MODULES).flat())].map((p) => pathToFileURL(path.resolve(lenderDir, p)).href);
    files.push(pathToFileURL(path.resolve(lenderDir, 'grokDiscovery.js')).href, pathToFileURL(path.resolve(lenderDir, 'known.js')).href);
    // The business search engine (Find businesses) reuses the lender stages: its modules must load the same way.
    for (const f of ['../business/engine.js', '../business/country.js', '../enrich/index.js', '../jobs.js', '../csv.js']) files.push(pathToFileURL(path.resolve(lenderDir, f)).href);
    const code = `for (const f of ${JSON.stringify(files)}) { try { await import(f); } catch (e) { console.error(f + ': ' + e.message); process.exitCode = 1; } }`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env: { ...process.env, VITEST: 'true' }, timeout: 60000 });
    expect(r.stderr.split('\n').filter((l) => /\.js: /.test(l))).toEqual([]);
    expect(r.status).toBe(0);
  });
});
