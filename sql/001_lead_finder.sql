-- AI Lead Finder DB: lender leads from the lender lead engine (server/src/lender).
-- Safe to run twice.
create table if not exists public.lender_lead_runs (
  name text primary key,
  run_at timestamptz,
  states text[],
  lenders integer not null default 0,
  grade_a integer not null default 0,
  grade_b integer not null default 0,
  grade_c integer not null default 0,
  blocked integer not null default 0,
  report text,
  synced_at timestamptz not null default now()
);

create table if not exists public.lender_leads (
  id text primary key,
  run_name text,
  company text not null,
  domain text,
  website text,
  grade text,
  points integer,
  rank integer,
  type text,
  type_confidence numeric,
  blocked text,
  owner_name text,
  owner_title text,
  owner_confirmed boolean,
  owner_email text,
  owner_email_status text,
  owner_phone text,
  owner_linkedin text,
  phone text,
  email text,
  city text,
  state text,
  lends_in text[],
  google_ads text,
  reviews integer,
  rating numeric,
  traffic_tier text,
  loans integer,
  last_loan date,
  loans_90d integer,
  why_fit text,
  research_score integer,
  data jsonb not null default '{}'::jsonb,
  csv jsonb,
  sales_status text not null default 'new',
  sales_note text,
  sales_updated_at timestamptz,
  sales_updated_by text,
  first_seen timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists lender_leads_rank on public.lender_leads (grade, points desc);
create index if not exists lender_leads_run on public.lender_leads (run_name);
create index if not exists lender_leads_state on public.lender_leads (state);

alter table public.lender_lead_runs enable row level security;
alter table public.lender_leads enable row level security;
-- No policies: only server code with the secret key reads and writes.
