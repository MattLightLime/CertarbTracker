import Link from "next/link";
import { createSupabaseServer } from "@/lib/supabase/server";
import { MissedCallRow, type MissedCall } from "@/components/MissedCallRow";
import { timezoneAbbreviation } from "@/lib/utils/datetime";

export const dynamic = "force-dynamic";

interface SearchParams {
  show?: string;
}

const WINDOW_HOURS = 72;

// Phones (normalized 10-digit) hidden from the followup queue — matched
// against EITHER the caller's number OR the tracking number called. Mirror
// of the EXCLUDED_PHONES list on /dashboard/calls.
const EXCLUDED_PHONES = ["9377663911", "4048733636"];

export default async function ReviewPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const supabase = createSupabaseServer();
  const sinceIso = new Date(Date.now() - WINDOW_HOURS * 3600 * 1000).toISOString();
  const showHandled = searchParams.show === "handled" || searchParams.show === "all";
  const showAll = searchParams.show === "all";

  let query = supabase
    .from("call_records")
    .select(
      "id, call_date, caller_phone_normalized, caller_phone_raw, caller_name, caller_city, caller_state, tracking_number, called_number_label, is_first_time_caller, handled, handled_at, handled_by_email, handled_note, lead_sources:lead_source_id(display_name)",
    )
    .eq("direction", "inbound")
    .eq("call_result", "missed")
    .eq("is_duplicate", false)
    .gte("call_date", sinceIso)
    .order("call_date", { ascending: false })
    .limit(500);

  if (!showAll) {
    query = query.eq("handled", showHandled);
  }

  const excludeList = `(${EXCLUDED_PHONES.join(",")})`;
  query = query
    .not("caller_phone_normalized", "in", excludeList)
    .not("tracking_number", "in", excludeList);

  const { data: rows } = await query;

  const calls: MissedCall[] = (rows ?? []).map((r) => {
    const src = (r as { lead_sources?: { display_name?: string } | null }).lead_sources;
    return {
      id: r.id as string,
      call_date: r.call_date as string,
      caller_phone_normalized: r.caller_phone_normalized as string | null,
      caller_phone_raw: r.caller_phone_raw as string | null,
      caller_name: r.caller_name as string | null,
      caller_city: r.caller_city as string | null,
      caller_state: r.caller_state as string | null,
      tracking_number: r.tracking_number as string | null,
      called_number_label: r.called_number_label as string | null,
      source_display_name: src?.display_name ?? null,
      is_first_time_caller: r.is_first_time_caller as boolean | null,
      handled: r.handled as boolean,
      handled_at: r.handled_at as string | null,
      handled_by_email: r.handled_by_email as string | null,
      handled_note: r.handled_note as string | null,
    };
  });

  const openCount = calls.filter((c) => !c.handled).length;
  const handledCount = calls.filter((c) => c.handled).length;

  return (
    <div className="space-y-4">
      <header>
        <h1 className="text-2xl font-semibold">Missed call followup</h1>
        <p className="text-sm text-muted-foreground">
          Inbound missed calls from the last {WINDOW_HOURS} hours. Mark each one
          handled with a short note for an audit trail. Times shown in{" "}
          <strong>{timezoneAbbreviation()}</strong>.
        </p>
      </header>

      <div className="flex flex-wrap items-center gap-2 text-sm">
        <FilterLink
          label={`Open (${openCount})`}
          active={!showHandled && !showAll}
          href="/dashboard/review"
        />
        <FilterLink
          label={`Handled (${handledCount})`}
          active={showHandled && !showAll}
          href="/dashboard/review?show=handled"
        />
        <FilterLink
          label="All"
          active={showAll}
          href="/dashboard/review?show=all"
        />
      </div>

      <div className="space-y-3">
        {calls.map((c) => (
          <MissedCallRow key={c.id} call={c} />
        ))}
        {calls.length === 0 && (
          <div className="rounded-lg border border-border p-8 text-center text-sm text-muted-foreground">
            {showAll
              ? `No missed calls in the last ${WINDOW_HOURS} hours.`
              : showHandled
              ? "No handled missed calls in this window yet."
              : "No open missed calls — nice work."}
          </div>
        )}
      </div>
    </div>
  );
}

function FilterLink({
  label,
  active,
  href,
}: {
  label: string;
  active: boolean;
  href: string;
}) {
  return (
    <Link
      href={href}
      className={
        active
          ? "rounded-md bg-accent px-3 py-1 text-accent-foreground"
          : "rounded-md border border-border px-3 py-1 hover:bg-muted"
      }
    >
      {label}
    </Link>
  );
}
