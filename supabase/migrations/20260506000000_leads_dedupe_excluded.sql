-- =============================================================================
-- Excluded phones + write-side leads dedupe + tracking-breakdown view
-- =============================================================================
-- Switches the leads model from "one row per ingestion event" to
-- "one row per unique caller phone." Adds a Supabase-managed exclude list so
-- numbers can be hidden from the All Leads view without a deploy. Adds a
-- view that returns each lead with an ordered breakdown of every tracking
-- number that phone has dialed, along with per-tracking call counts.
--
-- Safe to re-run: every step is idempotent or guarded.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. excluded_phones : Supabase-managed block list
-- -----------------------------------------------------------------------------
create table if not exists public.excluded_phones (
    phone_normalized text primary key,
    label            text,
    reason           text,
    created_at       timestamptz default now()
);

alter table public.excluded_phones enable row level security;

drop policy if exists "auth read" on public.excluded_phones;
create policy "auth read" on public.excluded_phones
  for select to authenticated using (true);

drop policy if exists "auth write" on public.excluded_phones;
create policy "auth write" on public.excluded_phones
  for all to authenticated using (true) with check (true);

-- Seed the two ALBERT tracking numbers that prompted this work.
insert into public.excluded_phones (phone_normalized, label, reason) values
  ('9377663911', 'ALBERT 937-766-3911', 'Personal/non-business tracking number — exclude from app.'),
  ('4048733636', 'ALBERT 404-873-3636', 'Personal/non-business tracking number — exclude from app.')
on conflict (phone_normalized) do nothing;

-- -----------------------------------------------------------------------------
-- 2. Aggregate columns on leads
-- -----------------------------------------------------------------------------
alter table public.leads
  add column if not exists contact_count   integer     default 1,
  add column if not exists last_contact_at timestamptz;

-- Backfill last_contact_at from lead_date on existing rows.
update public.leads
   set last_contact_at = lead_date
 where last_contact_at is null;

-- -----------------------------------------------------------------------------
-- 3. Collapse duplicate leads (one row per phone_normalized)
-- -----------------------------------------------------------------------------
-- For each phone with > 1 lead row:
--   - keep the OLDEST (canonical) row
--   - reassign FK references in lead_quote_matches + manual_review_queue to
--     the canonical row, dropping rows that would violate unique constraints
--   - set contact_count = number of rows, last_contact_at = max(lead_date)
--   - delete the non-canonical rows
do $$
declare
  rec record;
begin
  for rec in
    select phone_normalized,
           (array_agg(id order by lead_date asc, created_at asc))[1] as canonical_id,
           array_agg(id order by lead_date asc, created_at asc) as all_ids,
           count(*)::int as cnt,
           max(lead_date) as latest_date
      from public.leads
     where phone_normalized is not null
     group by phone_normalized
     having count(*) > 1
  loop
    -- Reassign matches that won't collide with an existing canonical match
    update public.lead_quote_matches lqm
       set lead_id = rec.canonical_id
     where lqm.lead_id = any(rec.all_ids)
       and lqm.lead_id <> rec.canonical_id
       and not exists (
         select 1 from public.lead_quote_matches lqm2
          where lqm2.lead_id = rec.canonical_id
            and lqm2.jobber_quote_id = lqm.jobber_quote_id
       );

    -- Drop the leftover dup-pointed matches that would have collided.
    delete from public.lead_quote_matches
     where lead_id = any(rec.all_ids)
       and lead_id <> rec.canonical_id;

    -- Reassign manual_review_queue refs (no unique-key collisions to worry about).
    update public.manual_review_queue
       set suggested_lead_id = rec.canonical_id
     where suggested_lead_id = any(rec.all_ids)
       and suggested_lead_id <> rec.canonical_id;

    update public.manual_review_queue
       set resolved_lead_id = rec.canonical_id
     where resolved_lead_id = any(rec.all_ids)
       and resolved_lead_id <> rec.canonical_id;

    -- Stamp aggregates on the canonical row.
    update public.leads
       set contact_count   = rec.cnt,
           last_contact_at = rec.latest_date
     where id = rec.canonical_id;

    -- Drop the duplicates.
    delete from public.leads
     where id = any(rec.all_ids)
       and id <> rec.canonical_id;
  end loop;
end $$;

-- -----------------------------------------------------------------------------
-- 4. Unique index on phone_normalized
-- -----------------------------------------------------------------------------
-- Partial: leads without a phone (web-form only, etc.) can still coexist.
create unique index if not exists idx_leads_phone_unique
  on public.leads(phone_normalized)
  where phone_normalized is not null;

-- After the dedupe collapse, no remaining leads should be flagged duplicate.
-- The leads.is_duplicate column predates write-side dedupe and is now
-- effectively always false; reset it so any stale flags don't leak through
-- the leads-page filter.
update public.leads set is_duplicate = false where is_duplicate is true;

-- -----------------------------------------------------------------------------
-- 5. RPC: upsert_lead_by_phone — atomic dedupe + exclusion
-- -----------------------------------------------------------------------------
-- Single entry point used by every sync/webhook path. Skips creation if the
-- phone is in excluded_phones. On a hit, increments contact_count and updates
-- last_contact_at + soft fields (name, market, city, state) WITHOUT touching
-- original attribution (lead_source_id, source_raw, lead_date, ingestion_source,
-- external_id). On a miss, inserts a new lead with contact_count = 1.
create or replace function public.upsert_lead_by_phone(
  p_phone            text,
  p_phone_raw        text,
  p_first_name       text,
  p_last_name        text,
  p_email            text,
  p_lead_source_id   uuid,
  p_source_raw       text,
  p_market           text,
  p_lead_date        timestamptz,
  p_ingestion_source text,
  p_external_id      text,
  p_raw_data         jsonb,
  p_city             text,
  p_state            text,
  p_zip              text,
  p_call_duration_sec integer
) returns uuid
language plpgsql
as $$
declare
  v_lead_id uuid;
begin
  if p_phone is null or length(p_phone) <> 10 then
    return null;
  end if;

  if exists (select 1 from public.excluded_phones where phone_normalized = p_phone) then
    return null;
  end if;

  select id into v_lead_id from public.leads where phone_normalized = p_phone;

  if v_lead_id is null then
    insert into public.leads (
      first_name, last_name, phone_normalized, phone_raw, email,
      lead_source_id, source_raw, market, status, lead_date,
      ingestion_source, external_id, raw_data,
      city, state, zip, call_duration_sec,
      contact_count, last_contact_at
    ) values (
      p_first_name, p_last_name, p_phone, p_phone_raw, p_email,
      p_lead_source_id, p_source_raw, p_market, 'new', p_lead_date,
      p_ingestion_source, p_external_id, p_raw_data,
      p_city, p_state, p_zip, p_call_duration_sec,
      1, p_lead_date
    )
    on conflict (ingestion_source, external_id) do update
      set last_contact_at = greatest(public.leads.last_contact_at, excluded.last_contact_at)
    returning id into v_lead_id;
  else
    update public.leads
       set contact_count   = contact_count + 1,
           last_contact_at = greatest(coalesce(last_contact_at, p_lead_date), p_lead_date),
           first_name      = coalesce(first_name, p_first_name),
           last_name       = coalesce(last_name,  p_last_name),
           email           = coalesce(email,      p_email),
           market          = coalesce(market,     p_market),
           city            = coalesce(city,       p_city),
           state           = coalesce(state,      p_state),
           zip             = coalesce(zip,        p_zip)
     where id = v_lead_id;
  end if;

  return v_lead_id;
end;
$$;

-- -----------------------------------------------------------------------------
-- 6. v_leads_with_tracking : leads page reads from this
-- -----------------------------------------------------------------------------
-- Hides leads whose phone is on the excluded list. For each remaining lead,
-- attaches a `tracking_breakdown` JSONB array of every tracking number that
-- phone has dialed, ordered by first-contact ascending. Each element:
--   { tracking_number, label, count, first_at }
create or replace view public.v_leads_with_tracking as
select
  l.*,
  coalesce(
    (
      select jsonb_agg(
               jsonb_build_object(
                 'tracking_number', tn,
                 'label',           label,
                 'count',           cnt,
                 'first_at',        first_at
               )
               order by first_at asc
             )
        from (
          select cr.tracking_number               as tn,
                 max(cr.called_number_label)      as label,
                 count(*)::int                    as cnt,
                 min(cr.call_date)                as first_at
            from public.call_records cr
           where cr.caller_phone_normalized = l.phone_normalized
             and cr.tracking_number is not null
             and cr.direction = 'inbound'
           group by cr.tracking_number
        ) per_tracking
    ),
    '[]'::jsonb
  ) as tracking_breakdown
from public.leads l
where l.phone_normalized is null
   or l.phone_normalized not in (select phone_normalized from public.excluded_phones);
