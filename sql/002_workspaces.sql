-- AI Lead Finder DB: make lender leads multi-tenant (one row per lender per workspace).
-- Run after 001_lead_finder.sql. Safe to run twice.
-- Existing rows (loaded before workspaces existed) get workspace_uuid '' = not assigned to any workspace.
alter table public.lender_leads add column if not exists workspace_uuid text not null default '';
alter table public.lender_leads add column if not exists job_id text;
alter table public.lender_lead_runs add column if not exists workspace_uuid text not null default '';
alter table public.lender_lead_runs add column if not exists job_id text;

alter table public.lender_leads drop constraint if exists lender_leads_pkey;
alter table public.lender_leads add constraint lender_leads_pkey primary key (workspace_uuid, id);
alter table public.lender_lead_runs drop constraint if exists lender_lead_runs_pkey;
alter table public.lender_lead_runs add constraint lender_lead_runs_pkey primary key (workspace_uuid, name);

drop index if exists public.lender_leads_rank;
create index if not exists lender_leads_ws_rank on public.lender_leads (workspace_uuid, grade, points desc);
create index if not exists lender_leads_ws_status on public.lender_leads (workspace_uuid, sales_status);
create index if not exists lender_lead_runs_ws on public.lender_lead_runs (workspace_uuid, synced_at desc);
