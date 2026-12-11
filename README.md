# LeadGen

Type a business category, a location and how many leads you want. LeadGen finds the businesses,
crawls their websites, identifies owners, founders and decision makers, and finds and verifies their emails and phone numbers.
Results stream in live and export to CSV.

## Run it

Double-click `start.bat`, or run:

```
cd server && npm install && npx playwright install chromium && npm start
cd client && npm install && npm run build      # one time, or after UI changes
```

Open http://localhost:5050.

For UI development, run `npm run dev` in `client/` (http://localhost:5173, proxies `/api` to the server).

## How it works

```
category + location
  │
  ├─ Discovery
  │    Google Maps (headless browser; reads the JSON Maps loads, ~5 businesses/second)
  │    ├─ first a text search, then a grid of map cells for larger targets
  │    OpenStreetMap / Overpass (free, tops up results)
  │    Google Places API (optional key)
  │
  ├─ Enrichment (16 businesses in parallel)
  │    Website crawl: homepage + best contact/about/team pages (JS sites rendered in the browser)
  │    → emails (mailto, text, Cloudflare-protected, "name [at] domain")
  │    → phones (tel: links + text, validated with libphonenumber), WhatsApp numbers
  │    → LinkedIn/Facebook/Instagram links, people + titles (JSON-LD, team cards, text patterns)
  │    Optional: AI extraction of names, LinkedIn search via Serper/Brave/SearXNG
  │
  ├─ Decision-maker email
  │    Uses the company's own email format when another staff email is known, otherwise
  │    generates candidates (first@, first.last@, flast@, ...) and verifies each over SMTP
  │    (MX lookup → RCPT TO, no email is sent; catch-all domains detected)
  │
  └─ Filters (must have email / phone / decision maker), one lead per domain, score, save, stream
```

### Email statuses

| Status | Meaning |
|---|---|
| Verified | The mail server confirmed the mailbox exists |
| On website | Published on the business's own site |
| Generic | info@, contact@, office@ … |
| Catch-all | Domain accepts every address, so the mailbox can't be confirmed; the best guess is shown |
| Unverified | Pattern guess; the server didn't give a definitive answer |

## LinkedIn profiles (free)

LinkedIn is never opened. The system reads public **search-engine results** for queries like
`site:linkedin.com/in "Chris Arrington" Arrington Roofing` and takes the name, headline and profile URL.

- Search runs through **ddgs** (open source, MIT), installed in `server/py/.venv` by `npm run setup:search`
  (and automatically by `start.bat`). The Node server starts it as a local helper on port 5051.
- Engines are tried in order `yahoo, bing, duckduckgo, brave` (override with `SEARCH_BACKENDS`).
- Queries: by the decision maker's name when known (3 phrasings), otherwise company + owner/founder.
- Matching ([linkedin.js](server/src/enrich/linkedin.js)):
  - **high**: a person known from the website, with the company in the result; or a new person whose
    headline names both the company and a leadership title
  - **medium**: company plus a weaker title, a known person in the right city, or two equally good profiles
  - anything else is dropped: a blank beats the wrong person
- Company names compared: Maps name, website title, og:site_name, JSON-LD name/legalName, copyright
  footer, and the domain ("arringtonroofing.com" ~ "Arrington Roofing").
- Free engines throttle heavy use from one IP. If hit rates drop, add `SERPER_API_KEY` (takes priority).

## Multi-tenant setup

- **Admin portal** at `/admin` (login from `ADMIN_EMAIL` / `ADMIN_PASSWORD` in `server/.env`): create, edit and delete
  workspaces; each gets a UUID, a daily lead quota and an auto-generated login. The admin can view that login at any
  time (stored AES-256-GCM encrypted with `ENCRYPTION_KEY`) and reset it.
- **Workspaces** at `/workspaces/:uuid/{new,searches,searches/:id,users}`; API under `/api/workspaces/:uuid/...`.
  Workspace admins add users on the Users page. Every API call checks the token belongs to that workspace.
- **Daily quota**: each saved lead takes one from the workspace's quota (atomic, Postgres function `lg_consume_quota`); searches stop when it runs
  out; resets at midnight `QUOTA_TIME_ZONE` (Europe/Berlin).
- One search runs at a time server-wide; others queue.

Local development: set `LEADFINDER_DB_URL` + `LEADFINDER_DB_SECRET_KEY` in `server/.env`, then `npm start` in `server/`.

## Production

AiroBase app "Lead Gen", built from `main` with the `Dockerfile`: https://lead-gen.apps.airosofts.com (port 3000).
Its settings are AiroBase environment variables (see `server/.env.example`); nothing secret is in the repo.
Outbound port 25 is usually blocked on hosts, so set `SMTP_VERIFY=false` there.

## Configuration

Copy `server/.env.example` to `server/.env`. Every key is optional.

- `SERPER_API_KEY` (or `BRAVE_API_KEY` / `SEARXNG_URL`): adds LinkedIn profile search for decision makers.
- `GOOGLE_PLACES_API_KEY`: the official API as an extra discovery source.
- `ANTHROPIC_API_KEY`: AI name extraction when the heuristics find nobody. The header badge shows if the key can't be used.

## Data

- One database, the Lead Finder DB (`LEADFINDER_DB_URL` + `LEADFINDER_DB_SECRET_KEY`, Postgres behind a PostgREST API),
  required:
  - `workspaces`, `app_admins`, `app_users`, `app_jobs`, `app_search_leads`, `app_usage`: workspaces, logins, searches,
    search leads, daily quota (`server/src/pgstore.js` maps the app's collections onto these tables);
  - `lender_leads`, `lender_lead_runs`: every lender lead, one row per lender per workspace, with its full research
    record, its CSV row and the sales status and notes.
- There is no MongoDB.
- Lender run files: `runs/<workspace uuid>/<date>-<name>/` (state.json, leads.csv, leads.json, report.md, grok-job.txt).

Tests: `cd server && npm test` (the tests never load `server/.env`, so they can't reach real services).

## Lender lead engine (Lender runs + Lender leads)

US private, hard-money and DSCR lenders that are active but under-marketed, with the owner and how to reach them.
How the engine works, stage by stage: [ENGINE.md](ENGINE.md).

- **Lender runs** page: start a run (name, states, how many lenders, Grok mode). Runs share the one-at-a-time queue
  with searches. By default a new run skips lenders this workspace already has.
- When a run ends its lenders are saved to the Lead Finder DB for that workspace. After a Grok answer is merged
  (webhook or pasted), the run is saved again. A re-save never touches the sales status or notes.
- **Lender leads** page: every lender of the workspace, filters (grade, Google Ads, owner, sales status, state, run),
  full detail with a source link for each fact, sales status + call notes, **Export CSV** of the filtered list
  (the engine's 88 columns first, then Sales Status / Sales Note / Sales Updated).
- Each workspace sees only its own lenders; deleting a workspace deletes its lenders too.
- Command line (for runs made outside the app): `node scripts/lender/run.js --name friday --states FL,TX --limit 60`,
  then `node scripts/lender/push-db.js <run> --workspace <uuid>` to load it into a workspace.
- Hand-built lists (e.g. Hamza's 62-column CSV): `node scripts/lender/import-csv-leads.js <file.csv> --workspace <uuid>`
  is a DRY RUN (inserts, merges with the fields they add, skips with why); `--apply` writes. Duplicates (same website
  domain or any 10-digit phone) only get our empty fields filled. `node scripts/lender/bench-hamza.js <file.csv>
  --workspace <uuid>` reports how many of the list's fit 4-5 leads the engine already has, and our grade for them.
- Rep batches: Lender leads page -> "Make batch" (20 leads with a phone, one time zone, best first; a lead is never
  batched twice, stored in `lender_leads.rep_batch` + `lender_rep_batches`) -> printable call sheet / CSV per batch.

### Lead Finder DB setup (once)

In the Lead Finder project's SQL editor run, in order:

1. `sql/001_lead_finder.sql` (tables `lender_leads`, `lender_lead_runs`)
2. `sql/002_workspaces.sql` (adds the workspace to every row; rows loaded before it get workspace `''`)
3. `sql/003_workspaces_table.sql` (table `workspaces`)
4. `sql/004_app_tables.sql` (logins, searches, search leads, daily quota; the server will not start without them)
5. `sql/005_rep_batches.sql` (rep batches; only the batch buttons need it)

### Grok bot

The engine sends A/B lenders to the Grok bot (`GROK_BOT_WEBHOOK_URL` + `GROK_BOT_KEY`) with a one-time token and the
address to report to: `LEADGEN_PUBLIC_URL` + `/api/lender/grok-report`. Without a public URL it writes the prompt
to `grok-job.txt` instead and the answer can be pasted on the run.

Discovery ("Find new lenders with Grok" on the Lender leads page, or "Also ask Grok for new lenders" on a run) sends
the same bot a job to find lenders posting new deals on X ("just funded", "now lending in <state>") and on the open
web, by state and city, for the last N days. Same webhook, token and report address. Lenders already in the
workspace get the dated posts added to their lead (`grokActivity` + research trail); new lenders are saved as
candidates and the next lender run for their state researches them. Discovery runs and candidates are kept in the
Lead Finder DB (`app_jobs` type `grok_discovery`, `app_search_leads`), so a redeploy does not lose them. No new SQL.

## First workspace from the environment

Set `SEED_WORKSPACE_UUID`, `SEED_WORKSPACE_NAME`, `SEED_WORKSPACE_DAILY_QUOTA` (0 = no limit), `SEED_WORKSPACE_EMAIL` and
`SEED_WORKSPACE_PASSWORD` and the server creates that workspace and its owner login on start (and adds the owner login if the workspace exists without it). Leads already in
the Lead Finder DB under that uuid show up in it right away.

Or add one workspace by hand on the server (touches nothing else): `cd server && node scripts/add-workspace.js --uuid <uuid> --name <name> --quota 0 --email <email> --password <password>`.

A daily lead quota of 0 means no limit (admin portal: "No limit" checkbox).

## Deploy with Docker

`Dockerfile` builds the client, installs Chromium and the free search helper, and starts the server on `$PORT`
(3000 in the image, health check `/api/health`). Set the variables from `server/.env.example` in the host's environment
(nothing secret is in the image). Keep `/app/runs` and `/app/server/cache` on volumes. The only database is the Lead
Finder DB (run `sql/001`-`004` first). The Dockerfile was written without a local Docker to test it on; check the first build log.

## Notes

- Scraping Google Maps is against Google's terms; use the Places API option if that matters for you.
- Cold outreach is regulated (CAN-SPAM, GDPR, TCPA for phone/SMS). Honor opt-outs.
