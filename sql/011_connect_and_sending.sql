-- AI Lead Finder DB: Connected-apps API + our own sending system. Run after 001-010. Safe to run twice.
-- (Named 011 because 005 is already sql/005_rep_batches.sql.) Only the server (secret key) uses these tables.
-- Until this file is run, the Campaigns / Send log parts of the API answer "Needs database setup (sql/011_connect_and_sending.sql)"
-- and the audit log is kept in a small kv row instead.
--
--   connect_campaigns   campaigns posted by a connected app (steps, inboxes, schedule); sending needs the master switch
--   connect_recipients  the audience of each campaign and where each person is in the sequence
--   connect_send_log    every email sent (and test sends) with the result: sent / delivered / opened / clicked / replied / bounced / failed
--   connect_audit_log   every Connected-apps API call (key, method, path, status)
-- Keys, scopes, sending settings, reply forwarding rules and the do-not-contact list are small and stay in
-- paid_api_settings kv rows (provider = 'kv:connect:...').

create table if not exists public.connect_campaigns (
  id text primary key,
  workspace_uuid text not null,
  name text not null,
  status text not null default 'draft',      -- draft | active | paused | finished | archived
  inboxes jsonb not null default '[]'::jsonb, -- sending inbox emails
  steps jsonb not null default '[]'::jsonb,   -- [{ subject, body, delayDays }]
  schedule jsonb not null default '{}'::jsonb, -- { startAt, timezone }
  audience jsonb not null default '{}'::jsonb, -- { source, count }
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists connect_campaigns_ws on public.connect_campaigns (workspace_uuid, updated_at desc);

create table if not exists public.connect_recipients (
  id text primary key,
  campaign_id text not null references public.connect_campaigns (id) on delete cascade,
  workspace_uuid text not null,
  email text not null,
  name text,
  company text,
  city text,
  source text,                                -- e.g. casa-libre:py:developer
  source_ref text,
  status text not null default 'queued',      -- queued | sending | done | replied | bounced | stopped | skipped
  step integer not null default 0,            -- next step to send (0 = first)
  next_at timestamptz,
  last_sent_at timestamptz,
  inbox text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (campaign_id, email)
);
create index if not exists connect_recipients_due on public.connect_recipients (workspace_uuid, status, next_at);
create index if not exists connect_recipients_email on public.connect_recipients (workspace_uuid, email);

create table if not exists public.connect_send_log (
  id text primary key,
  workspace_uuid text not null,
  campaign_id text,
  recipient_id text,
  recipient text not null,
  inbox text not null,
  step integer,
  subject text,
  status text not null,                       -- sent | delivered | opened | clicked | replied | bounced | failed | test
  error text,
  message_id text,
  test boolean not null default false,
  sent_at timestamptz,
  opened_at timestamptz,
  clicked_at timestamptz,
  replied_at timestamptz,
  bounced_at timestamptz,
  updated_at timestamptz not null default now()
);
create index if not exists connect_send_log_ws on public.connect_send_log (workspace_uuid, updated_at desc);
create index if not exists connect_send_log_campaign on public.connect_send_log (campaign_id, status);
create index if not exists connect_send_log_inbox on public.connect_send_log (inbox, sent_at desc);

create table if not exists public.connect_audit_log (
  id text primary key,
  at timestamptz not null default now(),
  key_id text,
  key_name text,
  workspace_uuid text,
  method text,
  path text,
  status integer,
  ms integer,
  ip text,
  note text
);
create index if not exists connect_audit_log_at on public.connect_audit_log (at desc);
create index if not exists connect_audit_log_key on public.connect_audit_log (key_id, at desc);

alter table public.connect_campaigns enable row level security;
alter table public.connect_recipients enable row level security;
alter table public.connect_send_log enable row level security;
alter table public.connect_audit_log enable row level security;
-- No policies: only server code with the secret key reads and writes.
