-- =============================================================================
-- Missed-call followup: mark calls "handled" with a note + auditor
-- =============================================================================
-- Operational workflow: someone reviews missed inbound calls every day,
-- calls back / handles each one, marks it done with a note. We track who
-- marked it so accountability is auditable.

alter table public.call_records
    add column if not exists handled            boolean not null default false,
    add column if not exists handled_at         timestamptz,
    add column if not exists handled_by         uuid,
    add column if not exists handled_by_email   text,
    add column if not exists handled_note       text;

-- Index optimized for the followup queue: missed inbound calls, recent first.
create index if not exists idx_cr_followup_queue
    on public.call_records(call_date desc)
    where direction = 'inbound'
      and call_result = 'missed'
      and is_duplicate = false
      and handled = false;
