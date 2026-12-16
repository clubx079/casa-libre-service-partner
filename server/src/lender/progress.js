// What a running lender run is doing, in plain words (Lender runs page), and whether it still moves.
export const STAGE_WORDS = {
  starting: 'Starting', discover: 'Reading lender directories', qualify: 'Checking lender websites', signals: 'Measuring their marketing', score: 'Scoring',
  people: 'Finding owners', contacts: 'Finding emails and phones', rescore: 'Final scoring', grok: 'Grok check', rank: 'Saving', done: 'Done',
};

/** "Finding owners: 12 of 40" */
export const progressText = (stage, done = null, total = null) => `${STAGE_WORDS[stage] || stage}${total ? `: ${done} of ${total}` : ''}`;

// Directory lines like "hardmoneyhome: 600/1085 profiles read".
export function directoryProgress(msg) {
  const m = String(msg).match(/^\w+: (\d+)\/(\d+) (?:profiles|deal pages|pages) read/);
  return m ? `${STAGE_WORDS.discover}: ${Number(m[1]).toLocaleString('en-US')} of ${Number(m[2]).toLocaleString('en-US')} pages` : null;
}

// Longest normal silence is one lender's 5-minute owner or contact search, so half that again over and over is stuck.
export const STALL_MS = 25 * 60000;
export class StalledError extends Error { constructor(stage, ms) { super(`stalled: nothing happened for ${Math.round(ms / 60000)} minutes (${progressText(stage)})`); this.stalled = true; } }

/**
 * Watches a run: touch() on every sign of life; `stalled` rejects when there was none for stallMs.
 * clear() ends the watch.
 */
export function watchRun({ stallMs = STALL_MS, stage = () => 'starting', now = () => Date.now(), everyMs = Math.min(30000, stallMs) } = {}) {
  let last = now(); let timer = null;
  const stalled = new Promise((_, reject) => {
    timer = setInterval(() => { const idle = now() - last; if (idle >= stallMs) { clearInterval(timer); reject(new StalledError(stage(), idle)); } }, everyMs);
    timer.unref?.();
  });
  stalled.catch(() => {});
  return { touch: () => { last = now(); }, stalled, clear: () => clearInterval(timer) };
}
