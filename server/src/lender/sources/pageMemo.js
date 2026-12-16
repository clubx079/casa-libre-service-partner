// What was read on the directory pages that list one lender (or one deal) per page, kept in the database
// (kv row "pages:<name>"). The page cache on disk is emptied by every deploy; without this store the first run
// after a deploy had to read ~1,500 pages one by one (over 30 minutes) before it could pick a single lender.
// A page already read is never requested again until it is old, and then only a few per run are renewed.
import { kvGet, kvSet } from '../../kv.js';

const DAY = 86400000;

export function createPageMemo(name, { maxAgeDays = 30, renewPerRun = 60, saveEvery = 100, log, get = kvGet, set = kvSet, now = () => Date.now() } = {}) {
  const key = `pages:${name}`;
  let pages = null; let fresh = 0; let renewed = 0;
  const today = () => Math.floor(now() / DAY);
  return {
    async load() {
      if (pages) return;
      try { pages = (await get(key))?.pages || {}; } catch (e) { pages = {}; log?.(`${name}: saved pages not loaded: ${e.message}`); }
    },
    /** What the page said last time, or undefined when it has to be read (new, or old and still room to renew). */
    read(url) {
      const hit = pages?.[url];
      if (!hit) return undefined;
      if (today() - hit[0] > maxAgeDays && renewed < renewPerRun) { renewed += 1; return undefined; }
      return hit[1];
    },
    /** The old answer of a page that could not be read now. */
    last: (url) => pages?.[url]?.[1],
    async keep(url, value) {
      pages[url] = [today(), value];
      if (++fresh >= saveEvery) await this.save();
    },
    async save() {
      if (!fresh) return;
      fresh = 0;
      try { await set(key, { pages }); } catch (e) { log?.(`${name}: read pages not saved: ${e.message}`); }
    },
    size: () => Object.keys(pages || {}).length,
  };
}

/** Read and parse one page per url through the memo -> parsed values in order (null = not loaded). */
export async function readPages({ urls, name, fetcher, parse, ttlDays, cacheOnly = false, log, every = 100, label = 'pages', maxAgeDays = ttlDays }) {
  const memo = fetcher.keepPages ? createPageMemo(name, { maxAgeDays, log, ...(typeof fetcher.keepPages === 'object' ? fetcher.keepPages : {}) }) : null;
  await memo?.load();
  const out = []; let loaded = 0;
  try {
    for (const u of urls) {
      const known = memo && (cacheOnly ? memo.last(u) : memo.read(u));
      if (known) { out.push(known); continue; }
      const page = await fetcher.get(u, { ttlDays, cacheOnly });
      const v = page ? parse(page.html, u) : null;
      if (v && memo && !cacheOnly) await memo.keep(u, v);
      out.push(v || memo?.last(u) || null);
      if (!cacheOnly && ++loaded % every === 0) log?.(`${name}: ${out.length}/${urls.length} ${label} read`);
    }
  } finally { await memo?.save(); }
  return out;
}
