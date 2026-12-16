# Lender lead engine (v2) — shared contract for all builders

Goal (Roland, Dec 9 meeting): a ranked list of US **private / hard-money / DSCR lenders** that are
**active but under-marketed** and whose **owner is easy to reach**, for Nick (commission sales rep) to
cold call / email. Each lead: company, website, owner name + title, owner email + phone, business email +
phone, LinkedIn (owner + company), other socials, Google rating + reviews, runs Google Ads yes/no,
traffic tier, A/B/C score, one-line "why they fit", a source URL for every fact.
Big, hard-to-reach lenders are dropped (Kiavi, Velocity, Anchor Loans, RCN Capital, Lima One, CoreVest,
Green Box, ...). Banks, credit unions and non-lenders are dropped. **A blank beats a wrong value.**

The existing engine (server/src: Google Maps browser scraper, website crawler, SMTP verify, LinkedIn
matcher via the free ddgs helper) stays and is reused. Its known accuracy problems, to fix:
1. pattern-guessed emails saved as the email (SMTP verify usually can't run: port 25 blocked / catch-all);
2. decision maker picked by title keywords from any page (testimonials, staff);
3. LinkedIn accepted on headline/snippet text, loose name match, "medium" kept;
4. discovery by Maps category returns banks/brokers/credit unions;
5. no "needs our marketing" signals.

## Rules for every change

- Development: keep run output (`runs/`) and caches (`server/cache/`) out of git; never commit `server/.env`.
  Use the Playwright browsers installed by `npx playwright install chromium` (leave `PLAYWRIGHT_BROWSERS_PATH`
  unset unless the browsers really are there).
- **No Google APIs at all** (no Places API, CrUX API, PageSpeed API, Custom Search, BigQuery). Reading
  public Google web pages (Maps, search results, Ads Transparency Center) with the existing Playwright
  browser is allowed — slowly, politely, with backoff.
- Paid things allowed: **Claude API** (`ANTHROPIC_API_KEY` in server/.env, model `claude-haiku-5-5`; keep
  dev usage small), **MillionVerifier** (`MILLIONVERIFIER_API_KEY`, not bought yet: code it, fall back
  when missing), **Grok** only through our Grok Pro bot (the admin's bot job/report protocol), NOT the xAI API.
  Nothing else paid.
- Order of work in a daily schedule round: free research for every lender, then paid calls only while the lender can
  still become a good lead (`server/src/paid/worth.js`), best fit first: owner email, then business email until one exists,
  then DataForSEO (good leads only). The others are always saved with what the free research found.
- Never print secrets (keys, passwords) in output or logs.
- Never send an email, message, form or post to anyone. SMTP checks stop at RCPT TO (no DATA).
- Never log in to LinkedIn or fetch linkedin.com pages directly; LinkedIn URLs come from search results,
  the lender's own website, or the Grok bot.
- Public pages only. Rate-limit every source; identify as a normal browser; cache fetched pages on disk
  (`server/cache/`, git-ignored) so reruns don't hit sites again.
- Tests: vitest, offline, with saved HTML/JSON fixtures in `server/test/fixtures/lender/`. Live checks only
  as small smoke runs (scripts under `server/scripts/lender/`). Do NOT use the browser to test the UI and
  take no screenshots.
- Edit only the files you own (below). Need a change elsewhere? Put it in your final report.

## Layout and owners (all new code under server/src/lender/)

| Owner | Files | Exports |
|---|---|---|
| A Discovery | `lender/sources/*.js`, `lender/qualify.js`, `lender/blocklist.js` | `discoverLenders(opts)`, `qualifyLender(lender)` |
| B Signals | `lender/signals/*.js`, `lender/score.js` | `collectSignals(lender)`, `scoreLender(lender)` |
| C People & contacts | `lender/people/*.js`, `lender/contacts/*.js` | `findDecisionMaker(lender)`, `findContacts(lender)` |
| D Pipeline | `lender/schema.js`, `lender/pipeline.js`, `lender/grok.js`, `lender/export.js`, `lender/eval/*`, `scripts/lender/*`, lender job type in jobs.js/app.js | `runLenderPipeline(opts)` |

Every stage function is `async`, takes the lender record, and returns the SAME record with its fields
filled (never removes other stages' data). Each may throw only for programming errors; network failures
become `lender.notes.push('<stage>: <why>')`.

## The lender record (lender/schema.js `newLender()` makes an empty one)

```js
{
  id,                       // stable: root domain, else slug(company)+state
  company, domain, website,
  hq: { city, state, address },
  discoveredFrom: [{ source, url, detail }],   // e.g. { source:'privatelenderlink', url, detail:'137 loans Q2 2025 Miami-Dade' }
  type: 'direct_lender'|'broker'|'bank'|'credit_union'|'not_lender'|'unknown',
  typeEvidence: { confidence: 0..1, reasons: [], url },
  products: [],             // 'dscr','fix_flip','bridge','construction','hard_money','rental','commercial'
  blocked: null | 'big_lender'|'bank'|'credit_union'|'not_lender'|'duplicate',
  activity: { loans, period, source, url } | null,
  signals: {
    googleAds:  { running: true|false|null, evidence, url, adCount, liveAds30d, liveAds30dAtLeast },  // Ads Transparency + AW- tag; liveAds30d = ads last shown within 30 days
    tags:       { googleAds, ga4, gtm, metaPixel, linkedinInsight, other: [] },
    gbp:        { rating, reviews, url, name } | null,
    traffic:    { tier: 'none'|'low'|'medium'|'high'|null, evidence, sitemapUrls, sitemapLastmod, ... },
    site:       { reachable, https, hasPhone, hasForm, hasApply, copyrightYear, platform, loadSeconds, llmsTxt, llmsTxtUrl, phones: [], issues: [] },
  },
  score: { grade: 'A'|'B'|'C'|null, points, reasons: [], whyFit },
  pitch: { opener, gaps: [{ key, fact, offer, source, url }] },   // only observed gaps (pitch.js); CSV pitch_opener / pitch_gaps
  decisionMaker: null | { name, firstName, lastName, title, sources: [{ source, url }], confirmed: bool },
  people: [{ name, title, sources: [{ source, url }] }],
  contacts: {
    business: { emails: [{ value, source, url, status }], phones: [{ value, e164, type: 'mobile'(labelled cell/text on the page)|'toll_free'|'unknown', source, url }], whatsapp: [] },
    owner: { email: null | { value, status: 'verified'|'risky'|'catch_all'|'guess'|'invalid'|'unknown', source, url },
             phone: null | { value, e164, source, url } },
  },
  linkedin: { company: null | { url, confidence, source }, owner: null | { url, confidence: 'confirmed'|'likely', source } },
  socials: { instagram, facebook, x, youtube, tiktok },
  grok: null | { checkedAt, runId, findings: {}, sources: [] },
  notes: [], stages: { discover, qualify, signals, score, people, contacts, grok },   // ISO time each stage ran
  // Optional (rep outputs + imported hand research, lender/reps.js + lender/importCsv.js):
  leadSource: 'airosofts_db' | 'rep_sourced',            // missing = 'airosofts_db'
  pitch: null | { opener, gaps: [string], source },      // call-sheet opener + numbered "what to pitch"
  compliance: null | { dncStatus: 'not_scrubbed'|..., callCompliance, emailOptOut },
  manualResearch: { [sourceTag]: { leadId, fitScore, fitReason, activityEvidence, nmlsId, size, website, googleAds, sourceUrls, ... } },
  imports: [{ source, ref, at, fields, record }],          // in the DB only: re-applied on every run re-sync
}
```

Status words: email `verified` = mailbox confirmed (MillionVerifier "ok" or SMTP 250 on a non-catch-all
domain); `risky`/`catch_all` = domain accepts anything; `guess` = pattern only, never checked;
`invalid` = rejected. **Only `verified` owner emails may be used for sending.**

Decision maker rule: a person becomes `decisionMaker` only with a leadership title (owner, founder,
CEO, president, managing member/partner, principal) AND `confirmed: true` needs 2 independent sources
(e.g. website + state register, register + LinkedIn headline, SEC Form D + website). One source only →
keep in `people`, `decisionMaker.confirmed=false`.

LinkedIn owner `confirmed` = the lender's own site links the profile, OR (full name matches the confirmed
decision maker AND the result headline names the company) AND the Grok bot (or a 2nd search) agrees.
`likely` = one of those. Anything weaker is dropped.

## Grade (B owns the exact points; intent)

A = actively lending (activity or clear direct-lender site) + not running Google Ads + few Google reviews
(< ~50) + weak/basic site or low traffic + decision maker found with a usable contact.
C = big / heavy marketing / no decision maker / no contact. B = in between.
Live Google Ads (Transparency Center, last 30 days): any live ads = at most B; 10+ live ads = C (already markets heavily).

## Output (D)

`runs/<date>-<name>/leads.csv` (ranked, Aerophone-friendly first columns: `First Name, Last Name, Phone,
Email, Company, Title`, then everything else incl. source URLs), `leads.json` (full records),
`report.md` (counts, field coverage, accuracy of the eval set).
