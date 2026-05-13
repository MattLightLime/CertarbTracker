-- =============================================================================
-- Site Leads — progressive web-form intake (ported from bcmaconnect)
-- =============================================================================
-- Captures multi-step estimate-widget submissions. The widget POSTs to
-- /api/site-leads/intake at every step (contact_info, address, media, submit)
-- so abandoned leads are captured. Each step is logged in site_lead_activities.
--
-- Kept as a separate subsystem from the main `leads` table because the shape
-- and lifecycle differ enough that overloading `leads` would be lossy. A future
-- migration can bridge site_leads -> leads once attribution rules are settled.
-- =============================================================================

create extension if not exists pgcrypto;

-- -----------------------------------------------------------------------------
-- site_leads : one row per estimate-widget submission, keyed by form_token
-- -----------------------------------------------------------------------------
create table if not exists public.site_leads (
    id                uuid default gen_random_uuid() primary key,
    -- Stable client-generated handle. The widget mints this on step 1 and
    -- sends it on every subsequent step so we can update the same row.
    form_token        text unique not null,
    first_name        text,
    last_name         text,
    email             text,
    phone_raw         text,
    phone_normalized  text,
    -- Comma-separated multi-select: tree_removal, trimming_pruning,
    -- tree_health, stump_grinding, emergency, other.
    service_type      text,
    -- abandoned_request | request_submitted | estimate_sent
    --   | appointment_scheduled | signed_estimate
    lead_status       text not null default 'abandoned_request',
    -- Last step the widget reported. NULL once lead_status='request_submitted'.
    abandon_step      text,
    address           text,
    address2          text,
    city              text,
    state             text,
    zip               text,
    notes             text,
    -- { gclid, fbclid, referrer, utm_source, utm_medium, utm_campaign,
    --   utm_term, utm_content, landing_page }
    attribution       jsonb,
    -- Slug identifying which widget/site this came from. Defaults to a single
    -- channel today; extend if you embed on more domains.
    source_slug       text not null default 'site_leads_widget',
    market            text,
    raw_data          jsonb,
    is_archived       boolean not null default false,
    created_at        timestamptz default now(),
    updated_at        timestamptz default now()
);

create index if not exists idx_site_leads_phone    on public.site_leads(phone_normalized) where phone_normalized is not null;
create index if not exists idx_site_leads_email    on public.site_leads(lower(email))     where email is not null;
create index if not exists idx_site_leads_status   on public.site_leads(lead_status);
create index if not exists idx_site_leads_created  on public.site_leads(created_at desc);
create index if not exists idx_site_leads_archived on public.site_leads(is_archived);

-- -----------------------------------------------------------------------------
-- site_lead_activities : per-step audit trail
-- -----------------------------------------------------------------------------
create table if not exists public.site_lead_activities (
    id            uuid default gen_random_uuid() primary key,
    site_lead_id  uuid not null references public.site_leads(id) on delete cascade,
    -- created | updated | completed | note
    type          text not null,
    -- Which widget step generated this activity (contact_info, address, ...)
    step          text,
    content       text,
    metadata      jsonb,
    created_at    timestamptz default now()
);

create index if not exists idx_sla_lead    on public.site_lead_activities(site_lead_id);
create index if not exists idx_sla_created on public.site_lead_activities(created_at desc);

-- -----------------------------------------------------------------------------
-- updated_at trigger (reuses tg_set_updated_at() from init_schema)
-- -----------------------------------------------------------------------------
drop trigger if exists set_updated_at on public.site_leads;
create trigger set_updated_at before update on public.site_leads
    for each row execute function public.tg_set_updated_at();

-- -----------------------------------------------------------------------------
-- RLS — authenticated read/write; service-role (intake) bypasses
-- -----------------------------------------------------------------------------
alter table public.site_leads           enable row level security;
alter table public.site_lead_activities enable row level security;

do $$
declare t text;
begin
    for t in select unnest(array['site_leads','site_lead_activities'])
    loop
        execute format('drop policy if exists "auth read" on public.%I', t);
        execute format(
            'create policy "auth read" on public.%I
             for select to authenticated using (true)', t);

        execute format('drop policy if exists "auth write" on public.%I', t);
        execute format(
            'create policy "auth write" on public.%I
             for all to authenticated using (true) with check (true)', t);
    end loop;
end$$;
