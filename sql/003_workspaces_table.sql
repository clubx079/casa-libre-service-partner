-- AI Lead Finder DB: workspaces table (names + daily lead limit), one row per workspace.
-- lender_leads.workspace_uuid / lender_lead_runs.workspace_uuid point to workspaces.uuid.
-- Logins stay in the app's MongoDB. Safe to run twice.
create table if not exists public.workspaces (
  uuid text primary key,
  name text not null,
  daily_quota integer not null default 0,  -- 0 = no limit
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.workspaces enable row level security;

insert into public.workspaces (uuid, name, daily_quota)
values ('3b9baa6e-25ce-460d-bb1c-1933b71d3941', 'Airosofts', 0)
on conflict (uuid) do update set name = excluded.name, daily_quota = excluded.daily_quota, updated_at = now();
