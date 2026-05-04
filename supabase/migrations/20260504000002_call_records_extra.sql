-- =============================================================================
-- Add answered-by + first-time-caller fields to call_records
-- =============================================================================

alter table public.call_records
  add column if not exists answered_by_name      text,
  add column if not exists answered_by_extension text,
  add column if not exists is_first_time_caller  boolean;

create index if not exists idx_cr_answered_by_ext on public.call_records(answered_by_extension);
create index if not exists idx_cr_first_time     on public.call_records(is_first_time_caller) where is_first_time_caller = true;
