-- AI Lead Finder DB: extra summary columns for the lead list (estimated visits, marketing verdict, WhatsApp).
-- Run after 001-005. Safe to run twice. Until it is run the server leaves these columns out.
alter table public.lender_leads add column if not exists visit_band text;
alter table public.lender_leads add column if not exists marketing text;
alter table public.lender_leads add column if not exists whatsapp text;
