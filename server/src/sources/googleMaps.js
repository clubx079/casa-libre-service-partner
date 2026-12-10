import { newContext } from '../browser.js';
import { gridCenters } from './geo.js';

const CARD = 'a.hfpxzc';

export function placeIdFromUrl(url) {
  const m = String(url).match(/!1s(0x[0-9a-f]+:0x[0-9a-f]+)/i);
  return m ? m[1] : null;
}

function coordsFromUrl(url) {
  const m = String(url).match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
  return m ? { lat: Number(m[1]), lng: Number(m[2]) } : null;
}

function zoomFor(cellWidthDeg) {
  const z = Math.log2((360 * 5) / Math.max(cellWidthDeg, 0.0005));
  return Math.min(16, Math.max(11, Math.round(z)));
}

export function buildSearchUrls(category, location, geo) {
  const urls = [`https://www.google.com/maps/search/${encodeURIComponent(`${category} in ${location}`)}?hl=en`];
  if (geo?.bbox) {
    for (const n of [3, 6]) {
      const width = (geo.bbox.east - geo.bbox.west) / n;
      const z = zoomFor(width);
      for (const c of gridCenters(geo.bbox, n)) {
        urls.push(`https://www.google.com/maps/search/${encodeURIComponent(category)}/@${c.lat.toFixed(5)},${c.lng.toFixed(5)},${z}z?hl=en`);
      }
    }
  }
  return urls;
}

async function acceptConsent(page) {
  if (!/consent\.google/.test(page.url())) {
    const btn = page.locator('form[action*="consent"] button, button[aria-label^="Accept all"]');
    if (!(await btn.count().catch(() => 0))) return;
  }
  const accept = page.locator('button:has-text("Accept all"), button:has-text("Reject all")').first();
  await accept.click({ timeout: 5000 }).catch(() => {});
  await page.waitForLoadState('domcontentloaded').catch(() => {});
}

function readPanel() {
  const q = (s) => document.querySelector(s);
  const label = (el, prefix) => (el?.getAttribute('aria-label') || '').replace(prefix, '').trim() || null;
  const phoneEl = q('[data-item-id^="phone:tel:"]');
  const ratingText = q('div.F7nice')?.textContent || '';
  const reviews = (q('div.F7nice span[aria-label*="review"]')?.getAttribute('aria-label') || ratingText).match(/\(?([\d,.]+)\)?\s*reviews?|\(([\d,.]+)\)/i);
  return {
    name: q('h1.DUwDvf')?.textContent?.trim() || null,
    category: q('button[jsaction*="category"]')?.textContent?.trim() || null,
    rating: parseFloat(ratingText) || null,
    reviews: reviews ? Number((reviews[1] || reviews[2]).replace(/[,.]/g, '')) : null,
    address: label(q('[data-item-id="address"]'), /^Address:\s*/),
    website: q('a[data-item-id="authority"]')?.href || null,
    phone: phoneEl ? phoneEl.getAttribute('data-item-id').replace('phone:tel:', '') : null,
    closed: /permanently closed/i.test(q('div[role="main"]')?.textContent || ''),
  };
}

function cleanWebsite(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.hostname.endsWith('google.com') && u.searchParams.get('q')) return cleanWebsite(u.searchParams.get('q'));
    for (const k of [...u.searchParams.keys()]) if (/^utm_|^gclid$|^fbclid$/i.test(k)) u.searchParams.delete(k);
    return u.toString();
  } catch { return null; }
}

async function scrapeTab(ctx, url, tabIndex, tabs, state, { shouldStop, onPlace, onLog, page: existing }) {
  const page = existing || await ctx.newPage();
  try {
    if (!existing) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await acceptConsent(page);
    }
    const first = await Promise.race([
      page.waitForSelector(CARD, { timeout: 20000 }).then(() => 'list'),
      page.waitForSelector('h1.DUwDvf', { timeout: 20000, state: 'attached' }).then(() => 'place'),
    ]).catch(() => null);
    if (!first) { onLog?.(`maps: no results for ${url}`); return; }

    if (first === 'place') {
      if (tabIndex === 0) {
        await page.waitForTimeout(1500);
        const p = await page.evaluate(readPanel);
        const id = placeIdFromUrl(page.url()) || p.name;
        if (p.name && !state.seen.has(id)) { state.seen.add(id); await onPlace({ ...p, website: cleanWebsite(p.website), placeId: id, mapsUrl: page.url(), ...coordsFromUrl(page.url()) }); }
      }
      return;
    }

    let i = tabIndex;
    let stale = 0;
    let lastName = null;
    while (!shouldStop()) {
      const count = await page.locator(CARD).count();
      if (i >= count) {
        const ended = await page.evaluate(() => /reached the end of the list/i.test(document.querySelector('div[role="feed"]')?.textContent || ''));
        if (ended || stale >= 4) break;
        await page.evaluate(() => document.querySelector('div[role="feed"]')?.scrollBy(0, 4000));
        await page.waitForTimeout(1200);
        stale = (await page.locator(CARD).count()) > count ? 0 : stale + 1;
        continue;
      }
      const card = page.locator(CARD).nth(i);
      i += tabs;
      const href = await card.getAttribute('href').catch(() => null);
      const id = placeIdFromUrl(href) || href;
      if (!id || state.seen.has(id)) continue;
      state.seen.add(id);
      const name = (await card.getAttribute('aria-label').catch(() => '')) || '';
      try {
        await card.scrollIntoViewIfNeeded({ timeout: 5000 });
        await card.click({ timeout: 8000 });
        await page.waitForFunction(
          ([n, prev]) => { const h = document.querySelector('h1.DUwDvf')?.textContent?.trim(); return h && (h === n.trim() || (h !== prev && !n)); },
          [name, lastName], { timeout: 8000 },
        ).catch(() => {});
        await page.waitForTimeout(500);
        const p = await page.evaluate(readPanel);
        if (!p.name || (lastName && p.name === lastName && p.name !== name)) continue;
        lastName = p.name;
        if (p.closed) continue;
        await onPlace({ ...p, website: cleanWebsite(p.website), placeId: id, mapsUrl: href, ...coordsFromUrl(href) });
      } catch (e) {
        onLog?.(`maps: failed on "${name}": ${e.message.split('\n')[0]}`);
      }
    }
  } finally {
    if (!existing) await page.close().catch(() => {});
  }
}

// ---------- fast path: parse the JSON Google Maps loads while scrolling ----------

function unwrapJson(raw) {
  const t = raw.replace(/\/\*""\*\/\s*$/, '').replace(/^\)\]\}'\n?/, '');
  let j = JSON.parse(t);
  if (j && typeof j.d === 'string') j = JSON.parse(j.d.replace(/^\)\]\}'\n?/, ''));
  return j;
}

export function parseMapsResponse(raw) {
  let j;
  try { j = unwrapJson(raw); } catch { return []; }
  const out = [];
  const walk = (n, depth) => {
    if (!Array.isArray(n) || depth > 9) return;
    for (const c of n) {
      const e = Array.isArray(c) ? c[1] : null;
      if (Array.isArray(e) && typeof e[11] === 'string' && typeof e[10] === 'string' && /^0x[0-9a-f]+:0x[0-9a-f]+$/i.test(e[10])) out.push(e);
      else walk(c, depth + 1);
    }
  };
  walk(j, 0);
  return out.map((e) => {
    const name = e[11];
    const full = typeof e[18] === 'string' ? e[18] : null;
    return {
      name,
      category: Array.isArray(e[13]) ? e[13][0] : null,
      categories: Array.isArray(e[13]) ? e[13] : [],
      rating: e[4]?.[7] ?? null,
      reviews: e[4]?.[8] ?? null,
      address: full && full.startsWith(name + ', ') ? full.slice(name.length + 2) : full,
      website: cleanWebsite(e[7]?.[0] || null),
      phone: e[178]?.[0]?.[3] || e[178]?.[0]?.[0] || null,
      lat: e[9]?.[2] ?? null,
      lng: e[9]?.[3] ?? null,
      placeId: e[10],
      mapsUrl: `https://maps.google.com/?cid=${BigInt(e[10].split(':')[1]).toString()}`,
    };
  });
}

async function scrapeQuery(ctx, url, state, { shouldStop, onPlace, onLog }) {
  const page = await ctx.newPage();
  let parsed = 0;
  let chain = Promise.resolve();
  page.on('response', (res) => {
    if (!/\/search\?tbm=map/.test(res.url())) return;
    chain = chain.then(async () => {
      const body = await res.text().catch(() => '');
      for (const p of parseMapsResponse(body)) {
        parsed += 1;
        if (shouldStop() || state.seen.has(p.placeId)) continue;
        state.seen.add(p.placeId);
        await onPlace(p);
      }
    });
  });
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await acceptConsent(page);
    const first = await Promise.race([
      page.waitForSelector(CARD, { timeout: 20000 }).then(() => 'list'),
      page.waitForSelector('h1.DUwDvf', { timeout: 20000, state: 'attached' }).then(() => 'place'),
    ]).catch(() => null);
    if (!first) return;
    if (first === 'place') {
      await page.waitForTimeout(1500);
      const p = await page.evaluate(readPanel);
      const id = placeIdFromUrl(page.url()) || p.name;
      if (p.name && !state.seen.has(id)) { state.seen.add(id); await onPlace({ ...p, website: cleanWebsite(p.website), placeId: id, mapsUrl: page.url(), ...coordsFromUrl(page.url()) }); }
      return;
    }
    // The first page of results is embedded in the HTML, not an XHR: read it from the cards.
    let stale = 0;
    while (!shouldStop()) {
      const count = await page.locator(CARD).count();
      const ended = await page.evaluate(() => /reached the end of the list/i.test(document.querySelector('div[role="feed"]')?.textContent || ''));
      if (ended || stale >= 4) break;
      await page.evaluate(() => document.querySelector('div[role="feed"]')?.scrollBy(0, 6000));
      await page.waitForTimeout(1000);
      stale = (await page.locator(CARD).count()) > count ? 0 : stale + 1;
    }
    await chain;
    // Cards whose data never arrived over XHR (the initial batch): click them in this tab.
    if (!shouldStop()) await scrapeTab(ctx, null, 0, 1, state, { shouldStop, onPlace, onLog, page });
    if (!parsed) onLog?.('maps: JSON parse returned nothing, used click fallback');
  } finally {
    await chain.catch(() => {});
    await page.close().catch(() => {});
  }
}

/**
 * Scrape Google Maps search results until shouldStop() is true or results run out.
 * Calls onPlace(place) for each unique business.
 */
export async function scrapeGoogleMaps({ category, location, geo, tabs = 4, shouldStop, onPlace, onLog }) {
  const ctx = await newContext();
  await ctx.route('**/*', (route) => (['image', 'media', 'font'].includes(route.request().resourceType()) ? route.abort() : route.continue()));
  const state = { seen: new Set() };
  const urls = buildSearchUrls(category, location, geo);
  let next = 0;
  const worker = async () => {
    while (next < urls.length && !shouldStop()) {
      const url = urls[next++];
      const before = state.seen.size;
      await scrapeQuery(ctx, url, state, { shouldStop, onPlace, onLog }).catch((e) => onLog?.(`maps: query failed: ${e.message.split('\n')[0]}`));
      onLog?.(`maps: ${decodeURIComponent(url.split('/search/')[1].split('?')[0])} → +${state.seen.size - before} (total ${state.seen.size})`);
    }
  };
  try {
    // The first (text) query alone usually covers small targets; grid cells run in parallel after it.
    if (urls.length) { next = 1; await scrapeQuery(ctx, urls[0], state, { shouldStop, onPlace, onLog }).catch((e) => onLog?.(`maps: ${e.message.split('\n')[0]}`)); onLog?.(`maps: main search → ${state.seen.size} places`); }
    await Promise.all(Array.from({ length: tabs }, worker));
  } finally {
    await ctx.close().catch(() => {});
  }
  return state.seen.size;
}
