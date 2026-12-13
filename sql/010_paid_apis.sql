-- AI Lead Finder DB: paid API control (Claude, DataForSEO, MillionVerifier). Run after 001-009. Safe to run twice.
-- Only the server (secret key) uses these tables.
--
--   paid_api_cache     every paid answer we bought, so nothing is bought twice (it survives deploys)
--   paid_api_usage     spend per provider per day (Europe/Berlin day), for the daily and monthly limits
--   paid_api_settings  the limits and lead rules set on the admin "Paid APIs" page (one row per provider)

create table if not exists public.paid_api_cache (
  provider text not null,          -- claude-type | claude-people | claude-business-people | claude-whyfit | dataforseo | millionverifier | mv-domain
  key text not null,               -- domain, email, or a hash of the prompt
  value jsonb not null,
  cost_usd numeric(12,6) not null default 0,
  saved_at timestamptz not null default now(),
  primary key (provider, key)
);
create index if not exists paid_api_cache_saved on public.paid_api_cache (saved_at);

create table if not exists public.paid_api_usage (
  provider text not null,          -- claude | dataforseo | millionverifier
  day text not null,               -- YYYY-MM-DD
  calls integer not null default 0,
  cost_usd numeric(12,6) not null default 0,
  skipped integer not null default 0, -- calls not made because a limit was reached
  primary key (provider, day)
);

create table if not exists public.paid_api_settings (
  provider text primary key,
  settings jsonb not null default '{}'::jsonb,
  updated_by text,
  updated_at timestamptz not null default now()
);

-- Add spend atomically (several runs can spend at the same time).
create or replace function public.lg_paid_usage_add(p_provider text, p_day text, p_calls integer, p_cost numeric, p_skipped integer)
returns void language plpgsql as $$
begin
  insert into public.paid_api_usage (provider, day, calls, cost_usd, skipped)
  values (p_provider, p_day, coalesce(p_calls, 0), coalesce(p_cost, 0), coalesce(p_skipped, 0))
  on conflict (provider, day) do update set
    calls = public.paid_api_usage.calls + excluded.calls,
    cost_usd = public.paid_api_usage.cost_usd + excluded.cost_usd,
    skipped = public.paid_api_usage.skipped + excluded.skipped;
end $$;

alter table public.paid_api_cache enable row level security;
alter table public.paid_api_usage enable row level security;
alter table public.paid_api_settings enable row level security;
