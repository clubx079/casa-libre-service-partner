-- Lead list: total recorded loan volume (12 months) and the average loan, in US dollars.
alter table public.lender_leads add column if not exists loan_volume_usd bigint;
alter table public.lender_leads add column if not exists avg_loan_usd bigint;
