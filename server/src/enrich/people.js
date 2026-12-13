import { config } from '../config.js';
import { httpJson } from '../http.js';
import { allowSpend, claudeCost, paidCacheGet, paidCacheSet, recordSpend, sha1 } from '../paid/index.js';
import { looksLikeName, titleRank } from '../extract.js';
import { freeSearch, freeSearchAvailable } from '../searchHelper.js';
import { buildQueries, scoreResults, domainLabelOf } from './linkedin.js';

// ---------- web search for LinkedIn profiles ----------
// Paid/keyed providers are used when configured; otherwise the free local ddgs helper.

export async function webSearch(query) {
  try {
    if (config.serperKey) {
      const d = await httpJson('https://google.serper.dev/search', { method: 'POST', headers: { 'X-API-KEY': config.serperKey }, body: { q: query, num: 10 } });
      return (d.organic || []).map((r) => ({ title: r.title, url: r.link, snippet: r.snippet || '' }));
    }
    if (config.braveKey) {
      const d = await httpJson(`https://api.search.brave.com/res/v1/web/search?count=10&q=${encodeURIComponent(query)}`, { headers: { 'X-Subscription-Token': config.braveKey } });
      return (d.web?.results || []).map((r) => ({ title: r.title, url: r.url, snippet: r.description || '' }));
    }
    if (config.searxngUrl) {
      const d = await httpJson(`${config.searxngUrl.replace(/\/$/, '')}/search?format=json&q=${encodeURIComponent(query)}`);
      return (d.results || []).map((r) => ({ title: r.title, url: r.url, snippet: r.content || '' }));
    }
  } catch {
    return null;
  }
  if (config.freeSearch && freeSearchAvailable()) return freeSearch(query, 8);
  return null;
}

/**
 * Find LinkedIn profiles of the business's decision makers.
 * Returns matches scored by linkedin.js (high/medium confidence), or [] when nothing reliable.
 */
export async function findLinkedInPeople({ businessName, aliases = [], domain, city, knownPeople = [], decisionMaker }) {
  const names = [...new Set([businessName, ...aliases].filter(Boolean))];
  const ctx = { aliases: names, domainLabel: domainLabelOf(domain), city, knownPeople };
  for (const q of buildQueries({ businessName, aliases: names, decisionMaker, city })) {
    const results = await webSearch(q);
    if (!results) return [];
    const matches = scoreResults(results, ctx);
    if (matches.length) return matches;
  }
  return [];
}

// ---------- optional LLM extraction ----------

// Set after an auth/billing error so we stop calling a key that can't work.
export const llmState = { disabledReason: null };

function apiErrorMessage(e) {
  const raw = e.message.replace(/^HTTP \d+:\s*/, '');
  try { return JSON.parse(raw).error?.message || raw; } catch { return raw.slice(0, 200); }
}

// Cheap startup check so the UI shows right away if the key can't be used (e.g. no credits).
export async function probeLlm() {
  if (!config.anthropicKey) return;
  await httpJson('https://api.anthropic.com/v1/messages', {
    method: 'POST', timeoutMs: 15000,
    headers: { 'x-api-key': config.anthropicKey, 'anthropic-version': '2023-06-01' },
    body: { model: config.anthropicModel, max_tokens: 1, messages: [{ role: 'user', content: 'ok' }] },
  }).catch((e) => {
    if (/HTTP (400|401|403|404)/.test(e.message)) llmState.disabledReason = apiErrorMessage(e);
  });
}

export async function llmExtractPeople(businessName, texts) {
  if (!config.anthropicKey || llmState.disabledReason) return [];
  const corpus = texts.map((t) => `### ${t.label} (${t.url})\n${t.text.slice(0, 4000)}`).join('\n\n').slice(0, 14000);
  const body = {
    model: config.anthropicModel,
    max_tokens: 600,
    messages: [{
      role: 'user',
      content: `From this website text for the business "${businessName}", list the owners, founders and senior decision makers explicitly named. Only include people clearly named in the text. Reply with JSON only: {"people":[{"name":"","title":""}]}\n\n${corpus}`,
    }],
  };
  try {
    // Same answer for the same site text: reuse it (90 days). Otherwise obey the Claude limits on the Paid APIs page.
    const key = sha1(`${businessName}\n${corpus}`);
    let json = await paidCacheGet('claude-business-people', key, 90);
    if (json == null) {
      if (!(await allowSpend('claude')).ok) return [];
      const d = await httpJson('https://api.anthropic.com/v1/messages', {
        method: 'POST', body, timeoutMs: 45000,
        headers: { 'x-api-key': config.anthropicKey, 'anthropic-version': '2023-06-01' },
      });
      const cost = claudeCost(d.usage);
      recordSpend('claude', { calls: 1, costUsd: cost });
      const text = d.content?.find((c) => c.type === 'text')?.text || '';
      json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
      await paidCacheSet('claude-business-people', key, json, cost);
    }
    return (json.people || []).filter((p) => looksLikeName(p.name)).map((p) => {
      const r = titleRank(p.title || '');
      return { name: p.name, title: p.title || '', role: r?.label || null, rank: (r?.rank || 30) + 2, source: 'llm' };
    });
  } catch (e) {
    if (/HTTP (400|401|403)/.test(e.message) && /credit|auth|key|permission|billing/i.test(e.message)) {
      llmState.disabledReason = apiErrorMessage(e);
      console.warn('AI extraction disabled:', llmState.disabledReason);
    }
    return [];
  }
}
