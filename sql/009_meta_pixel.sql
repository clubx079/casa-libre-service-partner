-- Lead list: Meta Pixel (Facebook ad tracking code) on the lender's website: 'yes' / 'no', null when not checked.
alter table public.lender_leads add column if not exists meta_pixel text;
