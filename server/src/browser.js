import { chromium } from 'playwright';
import { config } from './config.js';
import { UA } from './http.js';

let browserPromise = null;

export async function getBrowser() {
  if (!browserPromise) {
    browserPromise = chromium.launch({
      headless: config.headless,
      args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
    }).then((b) => {
      b.on('disconnected', () => { browserPromise = null; });
      return b;
    }).catch((e) => { browserPromise = null; throw e; });
  }
  return browserPromise;
}

export async function newContext(opts = {}) {
  const b = await getBrowser();
  const ctx = await b.newContext({ locale: 'en-US', userAgent: UA, viewport: { width: 1366, height: 900 }, ...opts });
  return ctx;
}

// Render a JS-heavy page and return its final HTML. Blocks heavy assets for speed.
export async function renderPage(url, timeoutMs = 15000) {
  const ctx = await newContext();
  try {
    await ctx.route('**/*', (route) => {
      const t = route.request().resourceType();
      return ['image', 'media', 'font', 'stylesheet'].includes(t) ? route.abort() : route.continue();
    });
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
    return { url: page.url(), html: await page.content() };
  } finally {
    await ctx.close().catch(() => {});
  }
}

export async function closeBrowser() {
  if (browserPromise) { const b = await browserPromise.catch(() => null); browserPromise = null; await b?.close().catch(() => {}); }
}
