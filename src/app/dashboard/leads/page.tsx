import Link from "next/link";
import { createSupabaseServer } from "@/lib/supabase/server";
import { formatPhone } from "@/lib/utils/phone";
import { formatDate } from "@/lib/utils/datetime";
import { LeadsFilterBar } from "@/components/LeadsFilterBar";

interface TrackingBreakdownEntry {
  tracking_number: string;
  label: string | null;
  count: number;
  first_at: string;
}

export const dynamic = "force-dynamic";

interface SearchParams {
  page?: string;
  source?: string;
  status?: string;
  market?: string;
  q?: string;
  from?: string;
  to?: string;
}

const PAGE_SIZE = 50;

export default async function LeadsPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const page = Math.max(1, Number.parseInt(searchParams.page ?? "1", 10) || 1);
  const supabase = createSupabaseServer();

  const { data: sources } = await supabase
    .from("lead_sources")
    .select("slug, display_name")
    .eq("is_active", true)
    .order("display_name");

  let query = supabase
    .from("v_leads_with_tracking")
    .select(
      "id, first_name, last_name, phone_normalized, email, market, status, lead_date, ingestion_source, contact_count, last_contact_at, tracking_breakdown, lead_sources:lead_source_id(slug,display_name)",
      { count: "exact" },
    )
    .order("lead_date", { ascending: false });

  if (searchParams.source) {
    const src = sources?.find((s) => s.slug === searchParams.source);
    if (src) {
      const { data } = await supabase.from("lead_sources").select("id").eq("slug", searchParams.source).maybeSingle();
      if (data) query = query.eq("lead_source_id", data.id);
    }
  }
  if (searchParams.status) query = query.eq("status", searchParams.status);
  if (searchParams.market) query = query.eq("market", searchParams.market);
  if (searchParams.from) query = query.gte("lead_date", searchParams.from);
  if (searchParams.to) query = query.lte("lead_date", searchParams.to);
  if (searchParams.q) {
    const term = `%${searchParams.q}%`;
    query = query.or(
      `first_name.ilike.${term},last_name.ilike.${term},email.ilike.${term},phone_normalized.ilike.${term}`,
    );
  }
  // Hide cross-system duplicates by default. Add ?show_dupes=1 to surface them.
  if ((searchParams as { show_dupes?: string }).show_dupes !== "1") {
    query = query.eq("is_duplicate", false);
  }
  // Excluded phones are filtered by the view itself (v_leads_with_tracking).

  const fromIdx = (page - 1) * PAGE_SIZE;
  const { data: leads, count } = await query.range(fromIdx, fromIdx + PAGE_SIZE - 1);
  const totalPages = Math.max(1, Math.ceil((count ?? 0) / PAGE_SIZE));

  return (
    <div className="space-y-4">
      <header className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">All Leads</h1>
        <span className="text-sm text-muted-foreground">{count ?? 0} total</span>
      </header>

      <LeadsFilterBar sources={sources ?? []} initial={searchParams} />

      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="min-w-full text-sm">
          <thead className="bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="px-3 py-2">Date</th>
              <th className="px-3 py-2">Name</th>
              <th className="px-3 py-2">Phone</th>
              <th className="px-3 py-2">Email</th>
              <th className="px-3 py-2">Source</th>
              <th className="px-3 py-2">Numbers contacted</th>
              <th className="px-3 py-2">Market</th>
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2">Ingestion</th>
            </tr>
          </thead>
          <tbody>
            {(leads ?? []).map((l) => {
              const src = (l as unknown as { lead_sources?: { display_name?: string } | null }).lead_sources;
              const breakdown = ((l as unknown as { tracking_breakdown?: TrackingBreakdownEntry[] }).tracking_breakdown ?? []);
              return (
                <tr key={l.id} className="border-t border-border hover:bg-muted/40">
                  <td className="px-3 py-2 text-xs text-muted-foreground">
                    {formatDate(l.lead_date)}
                  </td>
                  <td className="px-3 py-2">
                    <Link href={`/dashboard/leads/${l.id}`} className="hover:underline">
                      {[l.first_name, l.last_name].filter(Boolean).join(" ") || "—"}
                    </Link>
                  </td>
                  <td className="px-3 py-2">{formatPhone(l.phone_normalized)}</td>
                  <td className="px-3 py-2 text-xs">{l.email ?? "—"}</td>
                  <td className="px-3 py-2 text-xs">
                    {src?.display_name ?? <span className="text-muted-foreground">unattributed</span>}
                  </td>
                  <td className="px-3 py-2 text-xs">
                    <TrackingBreakdown entries={breakdown} />
                  </td>
                  <td className="px-3 py-2 text-xs">{l.market ?? "—"}</td>
                  <td className="px-3 py-2">
                    <span className="rounded-full bg-muted px-2 py-0.5 text-xs">{l.status}</span>
                  </td>
                  <td className="px-3 py-2 text-xs text-muted-foreground">{l.ingestion_source}</td>
                </tr>
              );
            })}
            {(!leads || leads.length === 0) && (
              <tr>
                <td colSpan={9} className="px-3 py-12 text-center text-muted-foreground">
                  No leads yet. Real-time ingestion lands here as soon as Phase 3 webhooks are wired up.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {totalPages > 1 && (
        <Pagination
          page={page}
          totalPages={totalPages}
          searchParams={searchParams}
        />
      )}
    </div>
  );
}

function TrackingBreakdown({ entries }: { entries: TrackingBreakdownEntry[] }) {
  if (!entries || entries.length === 0) {
    return <span className="text-muted-foreground">—</span>;
  }
  return (
    <div className="flex flex-col gap-0.5">
      {entries.map((e, i) => (
        <span key={e.tracking_number} className={i === 0 ? "font-medium" : ""}>
          {formatPhone(e.tracking_number) || e.tracking_number}
          {e.label ? ` · ${e.label}` : ""}
          {e.count > 1 ? ` (${e.count})` : ""}
          {i === 0 && entries.length > 1 ? <span className="ml-1 text-muted-foreground">(orig.)</span> : null}
        </span>
      ))}
    </div>
  );
}

function Pagination({
  page,
  totalPages,
  searchParams,
}: {
  page: number;
  totalPages: number;
  searchParams: SearchParams;
}) {
  const buildHref = (p: number) => {
    const q = new URLSearchParams();
    Object.entries(searchParams).forEach(([k, v]) => {
      if (v && k !== "page") q.set(k, v);
    });
    q.set("page", String(p));
    return `/dashboard/leads?${q.toString()}`;
  };
  return (
    <div className="flex items-center justify-end gap-2 text-sm">
      <Link
        href={buildHref(Math.max(1, page - 1))}
        className={page === 1 ? "pointer-events-none opacity-40" : "rounded-md border border-border px-3 py-1 hover:bg-muted"}
      >
        Prev
      </Link>
      <span className="text-muted-foreground">
        Page {page} of {totalPages}
      </span>
      <Link
        href={buildHref(Math.min(totalPages, page + 1))}
        className={page === totalPages ? "pointer-events-none opacity-40" : "rounded-md border border-border px-3 py-1 hover:bg-muted"}
      >
        Next
      </Link>
    </div>
  );
}
