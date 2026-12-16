import { describe, it, expect, vi } from 'vitest';
import { createPageMemo, readPages } from '../../src/lender/sources/pageMemo.js';
import { progressText, directoryProgress, watchRun } from '../../src/lender/progress.js';
import { runLenderPipeline } from '../../src/lender/pipeline.js';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

const store = () => { const m = new Map(); return { get: async (k) => structuredClone(m.get(k) || null), set: vi.fn(async (k, v) => { m.set(k, structuredClone(v)); }) }; };
const site = () => ({ reads: 0, async get(u) { this.reads += 1; return u.endsWith('/gone') ? null : { html: `name of ${u}` }; } });
const opts = (f, s, more = {}) => ({ urls: ['a', 'b', 'c/gone'], name: 'dir', fetcher: Object.assign(f, { keepPages: { get: s.get, set: s.set, ...more } }), parse: (html, u) => ({ u, html }), ttlDays: 30 });

describe('directory pages are kept in the database', () => {
  it('a new server (empty page cache) does not read pages again', async () => {
    const s = store(); const first = site();
    expect((await readPages(opts(first, s))).map((x) => x?.u)).toEqual(['a', 'b', undefined]);
    expect(first.reads).toBe(3);
    const afterDeploy = site();
    expect((await readPages(opts(afterDeploy, s))).filter(Boolean)).toHaveLength(2);
    expect(afterDeploy.reads).toBe(1); // only the page that did not load
  });
  it('reading that breaks off keeps what was read', async () => {
    const s = store(); const f = { n: 0, async get() { if (++this.n === 2) throw new Error('stopped'); return { html: 'x' }; } };
    await expect(readPages(opts(f, s))).rejects.toThrow('stopped');
    const next = site(); await readPages(opts(next, s)); expect(next.reads).toBe(2);
  });
  it('old pages are renewed a few per run, and stay usable when they do not load', async () => {
    const s = store(); const day = 86400000; await readPages(opts(site(), s, { now: () => 0 }));
    const later = site(); const out = await readPages(opts(later, s, { now: () => 40 * day, renewPerRun: 1 }));
    expect(later.reads).toBe(2); expect(out.filter(Boolean)).toHaveLength(2);
    const down = { async get() { return null; } };
    expect((await readPages(opts(down, s, { now: () => 90 * day }))).filter(Boolean)).toHaveLength(2);
  });
  it('a database problem never stops the reading', async () => {
    const bad = { get: async () => { throw new Error('db'); }, set: async () => { throw new Error('db'); } };
    expect((await readPages(opts(site(), bad))).filter(Boolean)).toHaveLength(2);
    expect(createPageMemo('x', bad).size()).toBe(0);
  });
});

describe('a run says what it is doing', () => {
  it('words', () => {
    expect(progressText('people', 12, 40)).toBe('Finding owners: 12 of 40');
    expect(directoryProgress('hardmoneyhome: 600/1085 profiles read')).toBe('Reading lender directories: 600 of 1,085 pages');
    expect(directoryProgress('memory: 200 MB')).toBe(null);
  });
  it('the pipeline reports the stage when it starts, not only when it ends', async () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prog-')); const seen = [];
    await runLenderPipeline({ name: 'p', runDir, states: ['FL'], limit: 2, grok: { mode: 'off' }, paidSignals: async (l) => l,
      onProgress: (s, d, t) => seen.push(`${s} ${d}/${t}`),
      modules: { __noDynamic: true, discoverLenders: async () => { expect(seen).toEqual(['discover null/null']); return [{ id: 'a.com', company: 'A', domain: 'a.com' }, { id: 'b.com', company: 'B', domain: 'b.com' }]; }, qualifyLender: async (l) => l } });
    expect(seen).toContain('qualify 0/2'); expect(seen).toContain('qualify 2/2');
    fs.rmSync(runDir, { recursive: true, force: true });
  });
  it('a run without any sign of life is ended', async () => {
    const w = watchRun({ stallMs: 40, everyMs: 10, stage: () => 'people' });
    await expect(w.stalled).rejects.toThrow(/^stalled: .*Finding owners/);
    const ok = watchRun({ stallMs: 80, everyMs: 10 }); let ended = false; ok.stalled.catch(() => { ended = true; });
    for (let i = 0; i < 6; i++) { await new Promise((r) => setTimeout(r, 30)); ok.touch(); }
    ok.clear(); expect(ended).toBe(false);
  });
});
