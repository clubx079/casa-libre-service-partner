-- AI Lead Finder DB: batches of lender leads for the sales reps (call sheets). Run after 001-004. Safe to run twice.
-- A lead is in at most one batch: lender_leads.rep_batch is set once (conditional update) and a run re-sync never
-- sends it, so batch membership survives re-syncs and redeploys.
alter table public.lender_leads add column if not exists rep_batch text;
alter table public.lender_leads add column if not exists rep_batched_at timestamptz;
create index if not exists lender_leads_ws_rep_batch on public.lender_leads (workspace_uuid, rep_batch);

create table if not exists public.lender_rep_batches (
  workspace_uuid text not null,
  id text not null,
  timezone text,
  lead_ids text[] not null default '{}',
  created_by text,
  created_at timestamptz not null default now(),
  primary key (workspace_uuid, id)
);
create index if not exists lender_rep_batches_ws on public.lender_rep_batches (workspace_uuid, created_at desc);

alter table public.lender_rep_batches enable row level security;
-- No policies: only server code with the secret key reads and writes.
