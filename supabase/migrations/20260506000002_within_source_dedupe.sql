-- =============================================================================
-- Within-source call dedupe + leads view: filter dupes from breakdown counts
-- =============================================================================
-- The existing dedupeCallRecords() flags GoTo records that mirror CallRail
-- records (cross-system). It does not catch within-source dupes — e.g., a
-- single inbound call that GoTo's API splits into 3 leg-records with
-- different legIds, or a customer who redials twice in 30 seconds.
--
-- This migration:
--   1. One-shot backfill on the existing data: cluster inbound calls by
--      (source_system, caller_phone_normalized, tracking_number) within a
--      rolling 120s window. For each cluster of >1 call, the canonical is
--      the first ANSWERED call (so a redial that eventually got answered
--      drops out of missed-followup) — falling back to the earliest call.
--      Non-canonical rows get is_duplicate=true + duplicate_of_id pointed
--      at the canonical.
--   2. Re-creates v_leads_with_tracking so the per-tracking call counts
--      ignore is_duplicate=true rows. Keeps the count honest after dedup.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Backfill within-source duplicates on existing call_records
-- -----------------------------------------------------------------------------
with grouped as (
  select id,
         source_system,
         caller_phone_normalized,
         tracking_number,
         call_date,
         call_result,
         -- Cluster id increments when the gap to the previous call (within
         -- the same caller+tracking+source partition) exceeds 120s.
         sum(
           case when prev_call_date is null
                     or call_date - prev_call_date > interval '120 seconds'
                then 1 else 0
           end
         ) over (
           partition by source_system, caller_phone_normalized, tracking_number
           order by call_date
         ) as cluster_id
    from (
      select id, source_system, caller_phone_normalized, tracking_number,
             call_date, call_result,
             lag(call_date) over (
               partition by source_system, caller_phone_normalized, tracking_number
               order by call_date
             ) as prev_call_date
        from public.call_records
       where direction = 'inbound'
         and caller_phone_normalized is not null
         and tracking_number is not null
    ) sub
),
canonical_per_cluster as (
  select source_system,
         caller_phone_normalized,
         tracking_number,
         cluster_id,
         (array_agg(id order by
            case when call_result = 'answered' then 0 else 1 end,
            call_date asc
         ))[1] as canonical_id,
         array_agg(id) as all_ids
    from grouped
   group by source_system, caller_phone_normalized, tracking_number, cluster_id
   having count(*) > 1
)
update public.call_records cr
   set is_duplicate    = true,
       duplicate_of_id = cpc.canonical_id
  from canonical_per_cluster cpc
 where cr.id = any(cpc.all_ids)
   and cr.id <> cpc.canonical_id
   and (cr.is_duplicate is not true or cr.duplicate_of_id is distinct from cpc.canonical_id);

-- Conversely: any call that ended up as the cluster's canonical should NOT
-- be flagged duplicate. Reset stale flags on canonicals (e.g., a previous
-- cross-system pass marked it dupe but we now consider it the within-source
-- canonical; cross-system pass will rerun on the next sync if relevant).
with grouped as (
  select id,
         source_system,
         caller_phone_normalized,
         tracking_number,
         call_date,
         call_result,
         sum(
           case when prev_call_date is null
                     or call_date - prev_call_date > interval '120 seconds'
                then 1 else 0
           end
         ) over (
           partition by source_system, caller_phone_normalized, tracking_number
           order by call_date
         ) as cluster_id
    from (
      select id, source_system, caller_phone_normalized, tracking_number,
             call_date, call_result,
             lag(call_date) over (
               partition by source_system, caller_phone_normalized, tracking_number
               order by call_date
             ) as prev_call_date
        from public.call_records
       where direction = 'inbound'
         and caller_phone_normalized is not null
         and tracking_number is not null
    ) sub
),
canonicals as (
  select (array_agg(id order by
            case when call_result = 'answered' then 0 else 1 end,
            call_date asc
         ))[1] as canonical_id
    from grouped
   group by source_system, caller_phone_normalized, tracking_number, cluster_id
)
update public.call_records cr
   set is_duplicate    = false,
       duplicate_of_id = null
  from canonicals c
 where cr.id = c.canonical_id
   and (cr.is_duplicate is true or cr.duplicate_of_id is not null);

-- -----------------------------------------------------------------------------
-- 2. v_leads_with_tracking : exclude duplicate call_records from breakdown counts
-- -----------------------------------------------------------------------------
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
             and cr.tracking_number not in (select phone_normalized from public.excluded_phones)
             and cr.direction = 'inbound'
             and cr.is_duplicate = false
           group by cr.tracking_number
        ) per_tracking
    ),
    '[]'::jsonb
  ) as tracking_breakdown
from public.leads l
where (l.phone_normalized is null
       or l.phone_normalized not in (select phone_normalized from public.excluded_phones))
  and (
    not exists (
      select 1 from public.call_records cr
       where cr.caller_phone_normalized = l.phone_normalized
         and cr.direction = 'inbound'
    )
    or exists (
      select 1 from public.call_records cr
       where cr.caller_phone_normalized = l.phone_normalized
         and cr.direction = 'inbound'
         and (
           cr.tracking_number is null
           or cr.tracking_number not in (select phone_normalized from public.excluded_phones)
         )
    )
  );
