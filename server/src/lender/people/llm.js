// Claude Haiku as a grounded checker for team/about page text.
// Short JSON answers only; every person it returns must appear verbatim in the page text.
import { config } from '../../config.js';
import { memo } from './cache.js';
import { allowSpend, claudeCost, paidCacheGet, paidCacheSet, recordSpend, sha1 } from '../../paid/index.js';
import { isPersonName, cleanPersonName } from './names.js';

// Haiku 5.5 list price per million tokens (input / output).
const PRICE_IN = 0.10; const PRICE_OUT = 0.50;
export const llmUsage = { calls: 0, cached: 0, inputTokens: 0, outputTokens: 0, usd: 0, disabled: null };

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['people'],
  properties: {
    people: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'title', 'quote'],
        properties: { name: { type: 'string' }, title: { type: 'string' }, quote: { type: 'string' } },
      },
    },
  },
};

async function callClaude(prompt) {
  if (!config.anthropicKey) return null;
  if (llmUsage.disabled) return null;
  // Daily / monthly Claude limits: admin Paid APIs page (src/paid).
  if (!(await allowSpend('claude')).ok) return null;
  const send = async (withFormat) => {
    const body = {
      model: config.anthropicModel || 'claude-haiku-5-5',
      max_tokens: 2000,
      output_config: withFormat ? { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } } : { effort: 'low' },
      messages: [{ role: 'user', content: prompt }],
    };
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: AbortSignal.timeout(60000),
      headers: { 'content-type': 'application/json', 'x-api-key': config.anthropicKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  };
  let r = await send(true).catch(() => null);
  if (r && !r.ok && r.status === 400 && /output_config|format|schema/i.test(JSON.stringify(r.data))) r = await send(false).catch(() => null);
  if (!r) return null;
  if (!r.ok) {
    if ([401, 403].includes(r.status) || /credit|billing/i.test(JSON.stringify(r.data))) llmUsage.disabled = `HTTP ${r.status}`;
    return null;
  }
  const u = r.data.usage || {};
  llmUsage.calls += 1;
  llmUsage.inputTokens += u.input_tokens || 0;
  llmUsage.outputTokens += u.output_tokens || 0;
  llmUsage.usd += ((u.input_tokens || 0) * PRICE_IN + (u.output_tokens || 0) * PRICE_OUT) / 1e6;
  recordSpend('claude', { calls: 1, costUsd: claudeCost(u) });
  if (r.data.stop_reason === 'refusal') return null;
  const text = (r.data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  try { return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); } catch { return null; }
}

const squash = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Keep only answers grounded in the page: the quote must occur in the text and contain the name.
 * Exported for tests.
 */
export function groundPeople(answer, pageText) {
  const hay = squash(pageText);
  const out = [];
  for (const p of answer?.people || []) {
    const name = cleanPersonName(p.name);
    if (!isPersonName(name)) continue;
    const q = squash(p.quote);
    if (!q || q.length < 6 || !hay.includes(q)) continue;
    const last = squash(name.split(' ').pop());
    if (!q.includes(last) || !hay.includes(squash(name).split(' ')[0])) continue;
    out.push({ name, title: String(p.title || '').replace(/\s+/g, ' ').trim().slice(0, 80), quote: p.quote });
  }
  return out;
}

/**
 * Ask Haiku who works at `company` in this about/team page text (testimonials, clients, borrowers,
 * blog authors excluded). Returns grounded [{ name, title, quote }] or null when the LLM is unavailable.
 * opts.llm: injectable (prompt) => answer for tests.
 */
export async function checkTeamText(company, pageText, opts = {}) {
  const text = String(pageText || '').replace(/\s+/g, ' ').slice(0, 9000);
  if (text.length < 80) return [];
  // Business leads (searches) get "the company"; lender runs keep their exact prompt (its answers are cached by prompt).
  const what = opts.kind === 'business' ? 'the company' : 'the lending company';
  const prompt = `Below is text from the About/Team page of ${what} "${company}".${opts.kind === 'business' ? ' The page may be in Spanish or Portuguese; give titles as the page writes them.' : ''}
List ONLY people the text explicitly presents as owners, founders, executives, partners or staff OF THIS COMPANY, with the title the text gives them.
Do NOT include: testimonial or review authors, clients, borrowers, investors quoted, blog/article authors, people from other companies, people only mentioned in passing.
For each person give "quote": a short exact copy (under 120 characters) of the page text that shows their name and title.
If nobody qualifies, return {"people": []}. Answer with JSON only.

PAGE TEXT:
${text}`;
  // LLM off (LENDER_LLM=false / opts.llm === false): nothing is sent (the heuristics alone decide).
  if (typeof opts.llm !== 'function' && (opts.llm === false || process.env.LENDER_LLM === 'false')) return null;
  const call = typeof opts.llm === 'function' ? opts.llm : callClaude;
  let answer;
  if (typeof opts.llm === 'function') answer = await call(prompt);
  else {
    // Bought answers are kept 90 days in the Lead Finder DB (survives deploys); the old disk cache still counts.
    const key = sha1(prompt);
    answer = (await paidCacheGet('claude-people', key, 90)) ?? (await memo('lender-llm', prompt, () => null, 90));
    if (answer == null) { answer = await call(prompt); if (answer != null) await paidCacheSet('claude-people', key, answer); }
  }
  if (answer == null) return null;
  return groundPeople(answer, text);
}
