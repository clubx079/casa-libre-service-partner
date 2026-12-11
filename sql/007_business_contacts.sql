-- Lead list: business phone and business email next to the owner's (owner_phone / owner_email already exist).
alter table public.lender_leads add column if not exists business_phone text;
alter table public.lender_leads add column if not exists business_email text;
alter table public.lender_leads add column if not exists business_email_status text;
