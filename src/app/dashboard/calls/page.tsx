import { createSupabaseServer } from "@/lib/supabase/server";
import { formatPhone } from "@/lib/utils/phone";
import { formatDate, formatTime, timezoneAbbreviation } from "@/lib/utils/datetime";
import Link from "next/link";

export const dynamic = "force-dynamic";

interface SearchParams {
  page?: string;
  source?: string;
  result?: string;
  first_time?: string;
  show_dupes?: string;
  show_excluded?: string;
}

const PAGE_SIZE = 100;

// Phones (normalized 10-digit) hidden by default — matched against EITHER
// the caller's number OR the tracking number called, so calls in either
// direction are filtered. show_excluded=1 surfaces them.
const EXCLUDED_PHONES = ["9377663911", "4048733636"];

// Lead source slugs hidden from the filter button row (still usable via ?source=).
const HIDDEN_SOURCE_SLUGS = new Set(["homepros_magazine"]);

export default async function CallsPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const page = Math.max(1, Number.parseInt(searchParams.page ?? "1", 10) || 1);
  const supabase = createSupabaseServer();

  const { data: sources } = await supabase
    .from("lead_sources")
    .select("id, slug, display_name, goto_number")
    .eq("is_active", true)
    .order("display_name");

  let query = supabase
    .from("call_records")
    .select(
      "id, call_date, caller_phone_normalized, caller_phone_raw, caller_name, caller_city, caller_state, called_number, called_number_label, tracking_number, duration_sec, call_result, answered_by_name, answered_by_extension, is_first_time_caller, lead_source_id, source_system, lead_sources:lead_source_id(slug, display_name)",
      { count: "exact" },
    )
    .eq("direction", "inbound")
    .order("call_date", { ascending: false });

  if (searchParams.source) {
    const src = (sources ?? []).find((s) => s.slug === searchParams.source);
    if (src) query = query.eq("lead_source_id", src.id);
  }
  if (searchParams.result) query = query.eq("call_result", searchParams.result);
  if (searchParams.first_time === "yes") query = query.eq("is_first_time_caller", true);
  if (searchParams.first_time === "no") query = query.eq("is_first_time_caller", false);
  // Hide cross-system duplicates by default (GoTo records that mirror CallRail
  // records on forwarded numbers). show_dupes=1 surfaces them.
  if (searchParams.show_dupes !== "1") {
    query = query.eq("is_duplicate", false);
  }
  if (searchParams.show_excluded !== "1") {
    const excludeList = `(${EXCLUDED_PHONES.join(",")})`;
    query = query
      .not("caller_phone_normalized", "in", excludeList)
      .not("tracking_number", "in", excludeList);
  }

  const fromIdx = (page - 1) * PAGE_SIZE;
  const { data: calls, count } = await query.range(fromIdx, fromIdx + PAGE_SIZE - 1);
  const totalPages = Math.max(1, Math.ceil((count ?? 0) / PAGE_SIZE));

  return (
    <div className="space-y-4">
      <header className="flex items-end justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Inbound Calls</h1>
          <p className="text-sm text-muted-foreground">
            Customer calls pulled from GoTo. {count ?? 0} total in last sync window.
            Times shown in <strong>{timezoneAbbreviation()}</strong>.
          </p>
        </div>
      </header>

      <div className="flex flex-wrap gap-2 text-sm">
        <FilterLink label="All" active={!searchParams.source && !searchParams.result && !searchParams.first_time} href="/dashboard/calls" />
        {(sources ?? [])
          .filter((s) => !HIDDEN_SOURCE_SLUGS.has(s.slug))
          .map((s) => (
            <FilterLink
              key={s.slug}
              label={s.display_name}
              active={searchParams.source === s.slug}
              href={`/dashboard/calls?source=${s.slug}`}
            />
          ))}
        <span className="ml-2 border-l border-border pl-2"></span>
        <FilterLink label="Answered" active={searchParams.result === "answered"} href="/dashboard/calls?result=answered" />
        <FilterLink label="Missed" active={searchParams.result === "missed"} href="/dashboard/calls?result=missed" />
        <FilterLink label="First-time only" active={searchParams.first_time === "yes"} href="/dashboard/calls?first_time=yes" />
        <span className="ml-2 border-l border-border pl-2"></span>
        <FilterLink
          label={searchParams.show_dupes === "1" ? "Hide duplicates" : "Show duplicates"}
          active={searchParams.show_dupes === "1"}
          href={
            searchParams.show_dupes === "1"
              ? "/dashboard/calls"
              : "/dashboard/calls?show_dupes=1"
          }
        />
        <FilterLink
          label={searchParams.show_excluded === "1" ? "Hide excluded callers" : "Show excluded callers"}
          active={searchParams.show_excluded === "1"}
          href={
            searchParams.show_excluded === "1"
              ? "/dashboard/calls"
              : "/dashboard/calls?show_excluded=1"
          }
        />
      </div>

      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="min-w-full text-sm">
          <thead className="bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="px-3 py-2">Date / Time</th>
              <th className="px-3 py-2">Caller</th>
              <th className="px-3 py-2">From #</th>
              <th className="px-3 py-2">Called #</th>
              <th className="px-3 py-2">Source</th>
              <th className="px-3 py-2">Result</th>
              <th className="px-3 py-2">Answered by</th>
              <th className="px-3 py-2 text-right">Duration</th>
              <th className="px-3 py-2 text-center">First-time?</th>
            </tr>
          </thead>
          <tbody>
            {(calls ?? []).map((c) => {
              const src = (c as { lead_sources?: { display_name?: string } | null }).lead_sources;
              return (
                <tr key={c.id} className="border-t border-border hover:bg-muted/30">
                  <td className="px-3 py-2 text-xs">
                    <div>{formatDate(c.call_date)}</div>
                    <div className="text-muted-foreground">{formatTime(c.call_date)}</div>
                  </td>
                  <td className="px-3 py-2">
                    <div>{c.caller_name || "—"}</div>
                    {c.caller_city && (
                      <div className="text-xs text-muted-foreground">
                        {c.caller_city}{c.caller_state ? `, ${c.caller_state}` : ""}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2 font-mono text-xs">{formatPhone(c.caller_phone_normalized) || c.caller_phone_raw || "—"}</td>
                  <td className="px-3 py-2 text-xs">
                    <div className="font-mono">{formatPhone(c.tracking_number) || "—"}</div>
                    {c.called_number_label && (
                      <div className="text-muted-foreground">{c.called_number_label}</div>
                    )}
                  </td>
                  <td className="px-3 py-2 text-xs">
                    {src?.display_name ?? <span className="text-muted-foreground">unattributed</span>}
                  </td>
                  <td className="px-3 py-2">
                    <span className={resultBadge(c.call_result)}>{c.call_result ?? "—"}</span>
                  </td>
                  <td className="px-3 py-2 text-xs">
                    {c.answered_by_name ?? <span className="text-muted-foreground">—</span>}
                    {c.answered_by_extension && (
                      <div className="text-muted-foreground">ext {c.answered_by_extension}</div>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right text-xs">{formatDuration(c.duration_sec)}</td>
                  <td className="px-3 py-2 text-center">
                    {c.is_first_time_caller === true ? (
                      <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs text-emerald-600">new</span>
                    ) : c.is_first_time_caller === false ? (
                      <span className="text-xs text-muted-foreground">repeat</span>
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </td>
                </tr>
              );
            })}
            {(!calls || calls.length === 0) && (
              <tr>
                <td colSpan={9} className="px-3 py-12 text-center text-muted-foreground">
                  No inbound calls yet. Run the GoTo sync to populate this table.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {totalPages > 1 && (
        <div className="flex items-center justify-end gap-2 text-sm">
          <Link
            href={pageHref(searchParams, Math.max(1, page - 1))}
            className={page === 1 ? "pointer-events-none opacity-40" : "rounded-md border border-border px-3 py-1 hover:bg-muted"}
          >
            Prev
          </Link>
          <span className="text-muted-foreground">Page {page} of {totalPages}</span>
          <Link
            href={pageHref(searchParams, Math.min(totalPages, page + 1))}
            className={page === totalPages ? "pointer-events-none opacity-40" : "rounded-md border border-border px-3 py-1 hover:bg-muted"}
          >
            Next
          </Link>
        </div>
      )}
    </div>
  );
}

function FilterLink({ label, active, href }: { label: string; active: boolean; href: string }) {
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

function resultBadge(result: string | null): string {
  switch (result) {
    case "answered":
      return "rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs text-emerald-600";
    case "missed":
      return "rounded-full bg-red-500/15 px-2 py-0.5 text-xs text-red-600";
    case "voicemail":
      return "rounded-full bg-amber-500/15 px-2 py-0.5 text-xs text-amber-600";
    default:
      return "text-xs";
  }
}

function formatDuration(seconds: number | null): string {
  if (!seconds || seconds <= 0) return "—";
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function pageHref(sp: SearchParams, p: number): string {
  const q = new URLSearchParams();
  if (sp.source) q.set("source", sp.source);
  if (sp.result) q.set("result", sp.result);
  if (sp.first_time) q.set("first_time", sp.first_time);
  q.set("page", String(p));
  return `/dashboard/calls?${q.toString()}`;
}
