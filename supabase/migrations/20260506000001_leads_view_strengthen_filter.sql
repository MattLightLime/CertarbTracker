-- =============================================================================
-- v_leads_with_tracking : strengthen excluded-phone filtering
-- =============================================================================
-- Previous version only hid leads whose own phone was on the excluded list.
-- That left visible the case we actually care about: a real customer phone
-- whose ONLY interaction with us was calling an excluded tracking number
-- (e.g., someone calling ALBERT's old number). This update:
--
--   * Hides a lead when EVERY one of its inbound calls was to an excluded
--     tracking number. Leads with at least one call to a non-excluded
--     tracking number (or with no calls at all — web form leads) still show.
--   * Excludes calls to excluded tracking numbers from the displayed
--     breakdown, so a lead who called both an excluded number and a real
--     one only sees the real one in the Numbers-contacted column.
-- =============================================================================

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
           group by cr.tracking_number
        ) per_tracking
    ),
    '[]'::jsonb
  ) as tracking_breakdown
from public.leads l
where (l.phone_normalized is null
       or l.phone_normalized not in (select phone_normalized from public.excluded_phones))
  and (
    -- Lead has no inbound calls (web-form lead, etc.) — always show.
    not exists (
      select 1 from public.call_records cr
       where cr.caller_phone_normalized = l.phone_normalized
         and cr.direction = 'inbound'
    )
    -- OR at least one inbound call wasn't to an excluded tracking number.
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
