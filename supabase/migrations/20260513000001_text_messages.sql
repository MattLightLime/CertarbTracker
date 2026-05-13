-- =============================================================================
-- text_messages — inbound + outbound SMS/MMS from GoTo Connect and CallRail
-- =============================================================================
-- Mirrors the shape of call_records: one row per provider event, keyed by
-- (source_system, external_id) for idempotent webhook upserts. Both providers
-- send SMS payloads to the existing call webhook URLs; the route handlers
-- detect SMS-shaped events and dispatch here.
-- =============================================================================

create extension if not exists pgcrypto;

create table if not exists public.text_messages (
    id                  uuid default gen_random_uuid() primary key,
    source_system       text not null,         -- 'goto' | 'callrail'
    external_id         text not null,         -- provider message id
    direction           text not null default 'inbound',  -- 'inbound' | 'outbound'

    -- The customer side of the conversation (whichever end isn't us).
    contact_phone_raw         text,
    contact_phone_normalized  text,
    contact_name              text,

    -- Our tracking / business number that received or sent the message.
    tracking_number      text,
    tracking_number_label text,

    body                 text,
    media_urls           jsonb,                 -- MMS attachments, array of urls

    message_date         timestamptz not null,
    lead_source_id       uuid references public.lead_sources(id),

    raw_payload          jsonb,
    created_at           timestamptz default now(),

    unique(source_system, external_id)
);

create index if not exists idx_tm_contact_phone on public.text_messages(contact_phone_normalized) where contact_phone_normalized is not null;
create index if not exists idx_tm_date          on public.text_messages(message_date desc);
create index if not exists idx_tm_source        on public.text_messages(lead_source_id);
create index if not exists idx_tm_tracking      on public.text_messages(tracking_number);
create index if not exists idx_tm_direction     on public.text_messages(direction);

alter table public.text_messages enable row level security;

drop policy if exists "auth read"  on public.text_messages;
create policy "auth read"  on public.text_messages
  for select to authenticated using (true);

drop policy if exists "auth write" on public.text_messages;
create policy "auth write" on public.text_messages
  for all to authenticated using (true) with check (true);
