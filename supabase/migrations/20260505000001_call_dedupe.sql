-- =============================================================================
-- Call dedupe: mark cross-system duplicates without deleting them
-- =============================================================================
-- Some GoTo tracking numbers route through CallRail tracking lines first
-- (CallRail answers, forwards to GoTo). Both systems log the same call.
-- Add a flag + back-reference so we can keep both records (forensic value:
-- recording, transcripts, dial-plan trace) but only count one in the UI.

alter table public.call_records
    add column if not exists is_duplicate    boolean not null default false,
    add column if not exists duplicate_of_id uuid references public.call_records(id) on delete set null;

alter table public.leads
    add column if not exists is_duplicate    boolean not null default false,
    add column if not exists duplicate_of_id uuid references public.leads(id) on delete set null;

create index if not exists idx_cr_not_duplicate
    on public.call_records(call_date desc)
    where is_duplicate = false;

create index if not exists idx_leads_not_duplicate
    on public.leads(lead_date desc)
    where is_duplicate = false;
