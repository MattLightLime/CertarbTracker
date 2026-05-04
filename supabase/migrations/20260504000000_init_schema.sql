-- =============================================================================
-- Certarb Lead Tracker — initial schema
-- =============================================================================
-- Tables, indexes, and the v_attribution_summary dashboard view.
-- Run via Supabase CLI:  supabase db push
-- Or copy/paste into the Supabase SQL editor.
-- =============================================================================

create extension if not exists pgcrypto;
create extension if not exists pg_trgm;

-- -----------------------------------------------------------------------------
-- lead_sources : reference table (10 channels seeded by next migration)
-- -----------------------------------------------------------------------------
create table if not exists public.lead_sources (
    id              uuid default gen_random_uuid() primary key,
    slug            text unique not null,
    display_name    text not null,
    source_type     text not null,
    tracking_method text not null,
    callrail_number text,
    goto_number     text,
    goto_label      text,
    market          text,
    is_active       boolean default true,
    notes           text,
    created_at      timestamptz default now(),
    updated_at      timestamptz default now()
);

-- -----------------------------------------------------------------------------
-- leads : master table, all sources
-- -----------------------------------------------------------------------------
create table if not exists public.leads (
    id                uuid default gen_random_uuid() primary key,
    first_name        text,
    last_name         text,
    phone_normalized  text,
    phone_raw         text,
    email             text,
    lead_source_id    uuid references public.lead_sources(id),
    source_raw        text,
    market            text,
    status            text not null default 'new',
    lead_date         timestamptz not null,
    ingestion_source  text not null,
    external_id       text,
    raw_data          jsonb,
    street            text,
    city              text,
    state             text,
    zip               text,
    job_type          text,
    description       text,
    call_duration_sec integer,
    created_at        timestamptz default now(),
    updated_at        timestamptz default now(),
    unique(ingestion_source, external_id)
);

create index if not exists idx_leads_phone   on public.leads(phone_normalized) where phone_normalized is not null;
create index if not exists idx_leads_source  on public.leads(lead_source_id);
create index if not exists idx_leads_date    on public.leads(lead_date);
create index if not exists idx_leads_status  on public.leads(status);
create index if not exists idx_leads_market  on public.leads(market);
create index if not exists idx_leads_name    on public.leads(lower(last_name), lower(first_name));

-- -----------------------------------------------------------------------------
-- jobber_quotes : synced from CSV / Google Sheets
-- -----------------------------------------------------------------------------
create table if not exists public.jobber_quotes (
    id                       uuid default gen_random_uuid() primary key,
    quote_number             integer unique not null,
    job_numbers              text,
    client_name              text,
    client_email             text,
    client_phone_raw         text,
    client_phone_normalized  text,
    service_street           text,
    service_city             text,
    service_province         text,
    service_zip              text,
    title                    text,
    line_items               text,
    status                   text not null,
    lead_source_raw          text,
    salesperson              text,
    subtotal                 numeric(12,2),
    total                    numeric(12,2),
    discount                 numeric(12,2),
    required_deposit         numeric(12,2),
    collected_deposit        numeric(12,2),
    drafted_date             date,
    sent_date                date,
    approved_date            date,
    converted_date           date,
    archived_date            date,
    csv_import_batch         text,
    imported_at              timestamptz default now(),
    updated_at               timestamptz default now()
);

create index if not exists idx_jq_phone   on public.jobber_quotes(client_phone_normalized);
create index if not exists idx_jq_name    on public.jobber_quotes(lower(client_name));
create index if not exists idx_jq_status  on public.jobber_quotes(status);
create index if not exists idx_jq_drafted on public.jobber_quotes(drafted_date);

-- -----------------------------------------------------------------------------
-- jobber_jobs
-- -----------------------------------------------------------------------------
create table if not exists public.jobber_jobs (
    id                       uuid default gen_random_uuid() primary key,
    job_number               integer unique not null,
    quote_number             integer,
    invoice_numbers          text,
    client_name              text,
    client_email             text,
    client_phone_raw         text,
    client_phone_normalized  text,
    lead_source_raw          text,
    service_street           text,
    service_city             text,
    service_province         text,
    service_zip              text,
    title                    text,
    line_items               text,
    salesperson              text,
    total_revenue            numeric(12,2),
    created_date             date,
    scheduled_start          date,
    closed_date              date,
    csv_import_batch         text,
    imported_at              timestamptz default now(),
    updated_at               timestamptz default now()
);

create index if not exists idx_jj_phone  on public.jobber_jobs(client_phone_normalized);
create index if not exists idx_jj_quote  on public.jobber_jobs(quote_number);
create index if not exists idx_jj_closed on public.jobber_jobs(closed_date);

-- -----------------------------------------------------------------------------
-- jobber_invoices
-- -----------------------------------------------------------------------------
create table if not exists public.jobber_invoices (
    id                       uuid default gen_random_uuid() primary key,
    invoice_number           integer unique not null,
    job_numbers              text,
    client_name              text,
    client_email             text,
    client_phone_raw         text,
    client_phone_normalized  text,
    lead_source_raw          text,
    subject                  text,
    status                   text not null,
    line_items               text,
    pre_tax_total            numeric(12,2),
    total                    numeric(12,2),
    tip                      numeric(12,2),
    balance                  numeric(12,2),
    deposit                  numeric(12,2),
    discount                 numeric(12,2),
    tax_amount               numeric(12,2),
    created_date             date,
    issued_date              date,
    due_date                 date,
    paid_date                date,
    csv_import_batch         text,
    imported_at              timestamptz default now(),
    updated_at               timestamptz default now()
);

create index if not exists idx_ji_phone  on public.jobber_invoices(client_phone_normalized);
create index if not exists idx_ji_status on public.jobber_invoices(status);
create index if not exists idx_ji_job    on public.jobber_invoices(job_numbers);

-- -----------------------------------------------------------------------------
-- call_records : unified CallRail + GoTo
-- -----------------------------------------------------------------------------
create table if not exists public.call_records (
    id                       uuid default gen_random_uuid() primary key,
    source_system            text not null,
    external_id              text,
    caller_phone_raw         text,
    caller_phone_normalized  text,
    called_number            text,
    called_number_label      text,
    call_date                timestamptz not null,
    duration_sec             integer,
    direction                text default 'inbound',
    call_result              text,
    recording_url            text,
    tracking_number          text,
    lead_source_id           uuid references public.lead_sources(id),
    participants             text,
    caller_name              text,
    caller_city              text,
    caller_state             text,
    campaign                 text,
    ad_group                 text,
    search_keyword           text,
    created_at               timestamptz default now(),
    unique(source_system, external_id)
);

create index if not exists idx_cr_phone  on public.call_records(caller_phone_normalized);
create index if not exists idx_cr_date   on public.call_records(call_date);
create index if not exists idx_cr_source on public.call_records(lead_source_id);

-- -----------------------------------------------------------------------------
-- lead_quote_matches : cross-reference w/ confidence
-- -----------------------------------------------------------------------------
create table if not exists public.lead_quote_matches (
    id                  uuid default gen_random_uuid() primary key,
    lead_id             uuid not null references public.leads(id) on delete cascade,
    jobber_quote_id     uuid not null references public.jobber_quotes(id) on delete cascade,
    match_method        text not null,
    match_confidence    numeric(3,2) not null,
    phone_match         boolean default false,
    name_match          boolean default false,
    date_proximity_days integer,
    status              text default 'auto',
    reviewed_by         uuid,
    reviewed_at         timestamptz,
    notes               text,
    created_at          timestamptz default now(),
    unique(lead_id, jobber_quote_id)
);

create index if not exists idx_lqm_lead   on public.lead_quote_matches(lead_id);
create index if not exists idx_lqm_quote  on public.lead_quote_matches(jobber_quote_id);
create index if not exists idx_lqm_status on public.lead_quote_matches(status);

-- -----------------------------------------------------------------------------
-- manual_review_queue
-- -----------------------------------------------------------------------------
create table if not exists public.manual_review_queue (
    id                  uuid default gen_random_uuid() primary key,
    jobber_quote_id     uuid not null references public.jobber_quotes(id) on delete cascade,
    reason              text not null,
    suggested_lead_id   uuid references public.leads(id),
    suggested_source_id uuid references public.lead_sources(id),
    candidate_leads     jsonb,
    status              text default 'pending',
    resolution          text,
    resolved_lead_id    uuid references public.leads(id),
    resolved_source_id  uuid references public.lead_sources(id),
    resolved_by         uuid,
    resolved_at         timestamptz,
    notes               text,
    created_at          timestamptz default now(),
    updated_at          timestamptz default now()
);

create index if not exists idx_mrq_status on public.manual_review_queue(status);
create index if not exists idx_mrq_quote  on public.manual_review_queue(jobber_quote_id);

-- -----------------------------------------------------------------------------
-- marketing_spend
-- -----------------------------------------------------------------------------
create table if not exists public.marketing_spend (
    id                   uuid default gen_random_uuid() primary key,
    lead_source_id       uuid not null references public.lead_sources(id),
    period_start         date not null,
    period_end           date not null,
    period_type          text default 'monthly',
    spend_amount         numeric(12,2) not null,
    impressions          integer,
    clicks               integer,
    platform_conversions integer,
    data_source          text,
    notes                text,
    created_at           timestamptz default now(),
    updated_at           timestamptz default now(),
    unique(lead_source_id, period_start, period_type)
);

-- -----------------------------------------------------------------------------
-- data_sync_log
-- -----------------------------------------------------------------------------
create table if not exists public.data_sync_log (
    id                uuid default gen_random_uuid() primary key,
    sync_type         text not null,
    source_table      text not null,
    batch_id          text,
    status            text not null,
    records_processed integer default 0,
    records_created   integer default 0,
    records_updated   integer default 0,
    records_skipped   integer default 0,
    records_errored   integer default 0,
    file_name         text,
    error_details     jsonb,
    started_at        timestamptz default now(),
    completed_at      timestamptz,
    created_at        timestamptz default now()
);

-- -----------------------------------------------------------------------------
-- v_attribution_summary : dashboard rollup
-- -----------------------------------------------------------------------------
create or replace view public.v_attribution_summary as
select
    ls.display_name as source_name,
    ls.slug         as source_slug,
    count(distinct l.id)               as total_leads,
    count(distinct lqm.jobber_quote_id) as total_quotes,
    count(distinct case when jq.status = 'Converted' then jq.id end) as won_jobs,
    count(distinct case when jq.status = 'Archived'  then jq.id end) as lost_quotes,
    round(
        count(distinct case when jq.status = 'Converted' then jq.id end)::numeric /
        nullif(count(distinct lqm.jobber_quote_id), 0) * 100, 1
    ) as close_rate,
    coalesce(sum(case when jq.status = 'Converted' then jq.total end), 0) as won_revenue,
    round(
        coalesce(sum(case when jq.status = 'Converted' then jq.total end), 0)::numeric /
        nullif(count(distinct case when jq.status = 'Converted' then jq.id end), 0), 0
    ) as avg_job_value
from public.lead_sources ls
left join public.leads l on l.lead_source_id = ls.id
left join public.lead_quote_matches lqm on lqm.lead_id = l.id and lqm.status <> 'rejected'
left join public.jobber_quotes jq on jq.id = lqm.jobber_quote_id
group by ls.id, ls.display_name, ls.slug
order by total_leads desc;

-- -----------------------------------------------------------------------------
-- updated_at triggers
-- -----------------------------------------------------------------------------
create or replace function public.tg_set_updated_at()
returns trigger language plpgsql as $$
begin
    new.updated_at = now();
    return new;
end;
$$;

do $$
declare t text;
begin
    for t in
        select unnest(array[
            'lead_sources','leads','jobber_quotes','jobber_jobs','jobber_invoices',
            'manual_review_queue','marketing_spend'
        ])
    loop
        execute format('drop trigger if exists set_updated_at on public.%I', t);
        execute format(
            'create trigger set_updated_at before update on public.%I
             for each row execute function public.tg_set_updated_at()', t);
    end loop;
end$$;

-- -----------------------------------------------------------------------------
-- RLS — enabled on all tables. For Phase 1 we allow authenticated users to
-- read/write. Fine-grained roles (admin vs. viewer) come in Phase 6.
-- Service-role key bypasses RLS regardless.
-- -----------------------------------------------------------------------------
alter table public.lead_sources         enable row level security;
alter table public.leads                enable row level security;
alter table public.jobber_quotes        enable row level security;
alter table public.jobber_jobs          enable row level security;
alter table public.jobber_invoices      enable row level security;
alter table public.call_records         enable row level security;
alter table public.lead_quote_matches   enable row level security;
alter table public.manual_review_queue  enable row level security;
alter table public.marketing_spend      enable row level security;
alter table public.data_sync_log        enable row level security;

do $$
declare t text;
begin
    for t in
        select unnest(array[
            'lead_sources','leads','jobber_quotes','jobber_jobs','jobber_invoices',
            'call_records','lead_quote_matches','manual_review_queue',
            'marketing_spend','data_sync_log'
        ])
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
