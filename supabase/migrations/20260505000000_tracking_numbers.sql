-- =============================================================================
-- tracking_numbers: 1-to-many phone-number → lead_source mapping
-- =============================================================================
-- A single lead_source can be reached via multiple tracking numbers
-- (e.g., 3 different CallRail trackers all attributing to "Google Ads").
-- The existing lead_sources.callrail_number / goto_number columns hold the
-- "primary" number per source; this table holds every additional one.
-- Sync code looks up by phone here first, falling back to the legacy columns.

create table if not exists public.tracking_numbers (
    phone_normalized  text primary key,
    lead_source_id    uuid not null references public.lead_sources(id) on delete cascade,
    source_system     text,                -- 'callrail' | 'goto' | NULL (any)
    label             text,                -- free-text display label
    created_at        timestamptz default now()
);

create index if not exists idx_tracking_numbers_source
    on public.tracking_numbers(lead_source_id);

alter table public.tracking_numbers enable row level security;

drop policy if exists "auth read" on public.tracking_numbers;
create policy "auth read" on public.tracking_numbers
  for select to authenticated using (true);

drop policy if exists "auth write" on public.tracking_numbers;
create policy "auth write" on public.tracking_numbers
  for all to authenticated using (true) with check (true);

-- Backfill from existing legacy columns so we don't lose what's already there.
insert into public.tracking_numbers (phone_normalized, lead_source_id, source_system)
select callrail_number, id, 'callrail'
  from public.lead_sources
 where callrail_number is not null
on conflict (phone_normalized) do nothing;

insert into public.tracking_numbers (phone_normalized, lead_source_id, source_system)
select goto_number, id, 'goto'
  from public.lead_sources
 where goto_number is not null
on conflict (phone_normalized) do nothing;
