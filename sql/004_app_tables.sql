-- AI Lead Finder DB: the app's own tables, so it runs on Postgres without MongoDB (MONGO_URI empty).
-- Uses public.workspaces from 003. Run after 001-003. Safe to run twice. Only the server (secret key) uses them.
create table if not exists public.app_admins (
  email text primary key,
  password_hash text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.app_users (
  id text primary key,
  workspace_uuid text not null,
  email text not null unique,
  name text,
  role text not null default 'member',
  generated boolean not null default false,
  password_hash text not null,
  password_enc text,
  created_at timestamptz not null default now()
);
create index if not exists app_users_ws on public.app_users (workspace_uuid);

-- Searches and lender runs
create table if not exists public.app_jobs (
  id text primary key,
  workspace_uuid text not null,
  type text,
  created_by text,
  category text,
  location text,
  target integer,
  options jsonb,
  run_dir text,
  status text,
  stats jsonb,
  error text,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists app_jobs_ws on public.app_jobs (workspace_uuid, created_at desc);
create index if not exists app_jobs_run_dir on public.app_jobs (run_dir);

-- Leads found by searches (lender leads are in lender_leads)
create table if not exists public.app_search_leads (
  seq bigint primary key,
  workspace_uuid text not null,
  job_id text not null,
  created_at timestamptz not null default now(),
  data jsonb
);
create index if not exists app_search_leads_job on public.app_search_leads (workspace_uuid, job_id, seq);

-- Leads saved per workspace per day (daily quota)
create table if not exists public.app_usage (
  workspace_uuid text not null,
  day text not null,
  leads integer not null default 0,
  primary key (workspace_uuid, day)
);

-- Take one lead from today's quota, atomically. p_quota 0 = no limit (still counted).
create or replace function public.lg_consume_quota(p_ws text, p_day text, p_quota integer)
returns boolean language plpgsql as $$
declare n integer;
begin
  insert into public.app_usage (workspace_uuid, day, leads) values (p_ws, p_day, 0)
  on conflict (workspace_uuid, day) do nothing;
  update public.app_usage set leads = leads + 1
  where workspace_uuid = p_ws and day = p_day and (coalesce(p_quota, 0) <= 0 or leads < p_quota)
  returning leads into n;
  return n is not null;
end $$;

alter table public.app_admins enable row level security;
alter table public.app_users enable row level security;
alter table public.app_jobs enable row level security;
alter table public.app_search_leads enable row level security;
alter table public.app_usage enable row level security;
