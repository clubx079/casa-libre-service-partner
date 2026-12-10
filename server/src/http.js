import { config } from './config.js';

export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const API_UA = 'LeadGen/1.0 (self-hosted lead research tool)';

export async function httpGet(url, { timeoutMs = config.fetchTimeoutMs, headers = {} } = {}) {
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'accept-language': 'en-US,en;q=0.9', ...headers },
  });
  const type = res.headers.get('content-type') || '';
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (type && !/html|text|xml/i.test(type)) throw new Error(`not html: ${type}`);
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  // Cap page size at 3 MB to protect memory.
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    chunks.push(value);
    if (size > 3_000_000) { reader.cancel().catch(() => {}); break; }
  }
  return { url: res.url, html: Buffer.concat(chunks).toString('utf8') };
}

export async function httpJson(url, { method = 'GET', body, headers = {}, timeoutMs = 30000 } = {}) {
  const res = await fetch(url, {
    method,
    body: body == null ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'user-agent': API_UA, accept: 'application/json', ...(body && typeof body !== 'string' ? { 'content-type': 'application/json' } : {}), ...headers },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 1000)}`);
  return res.json();
}
