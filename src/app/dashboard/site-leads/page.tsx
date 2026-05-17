import Link from "next/link";
import { createSupabaseServer } from "@/lib/supabase/server";
import { formatPhone } from "@/lib/utils/phone";
import { formatDate, formatTime, timezoneAbbreviation } from "@/lib/utils/datetime";
import {
  STATUS_LABELS,
  SITE_LEAD_STATUSES,
  statusBadgeClass,
  statusLabel,
  formatServiceType,
  formatAbandonStep,
} from "@/lib/site-leads/display";

export const dynamic = "force-dynamic";

interface SearchParams {
  page?: string;
  status?: string;
  service?: string;
  q?: string;
  archived?: string;
}

const PAGE_SIZE = 50;

const SERVICE_OPTIONS = [
  { value: "tree_removal", label: "Tree Removal" },
  { value: "trimming_pruning", label: "Trimming / Pruning" },
  { value: "tree_health", label: "Tree Health" },
  { value: "stump_grinding", label: "Stump Grinding" },
  { value: "emergency", label: "Emergency" },
  { value: "other", label: "Other" },
];

export default async function SiteLeadsPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const page = Math.max(1, Number.parseInt(searchParams.page ?? "1", 10) || 1);
  const supabase = createSupabaseServer();

  let query = supabase
    .from("site_leads")
    .select(
      "id, first_name, last_name, phone_normalized, phone_raw, email, service_type, lead_status, abandon_step, city, state, source_slug, created_at, is_archived",
      { count: "exact" },
    )
    .order("created_at", { ascending: false });

  // Filters.
  if (searchParams.archived === "1") {
    query = query.eq("is_archived", true);
  } else {
    query = query.eq("is_archived", false);
  }
  if (searchParams.status) query = query.eq("lead_status", searchParams.status);
  if (searchParams.service) {
    // service_type is comma-separated — match leads whose value CONTAINS the slug.
    query = query.ilike("service_type", `%${searchParams.service}%`);
  }
  if (searchParams.q) {
    const term = `%${searchParams.q}%`;
    query = query.or(
      `first_name.ilike.${term},last_name.ilike.${term},email.ilike.${term},phone_normalized.ilike.${term},city.ilike.${term}`,
    );
  }

  const fromIdx = (page - 1) * PAGE_SIZE;
  const { data: rows, count } = await query.range(fromIdx, fromIdx + PAGE_SIZE - 1);
  const totalPages = Math.max(1, Math.ceil((count ?? 0) / PAGE_SIZE));

  return (
    <div className="space-y-4">
      <header className="flex items-end justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Site Leads</h1>
          <p className="text-sm text-muted-foreground">
            Webform submissions from the estimate widget. {count ?? 0} total
            {searchParams.archived === "1" ? " (archived)" : ""}. Times in{" "}
            <strong>{timezoneAbbreviation()}</strong>.
          </p>
        </div>
      </header>

      {/* Status tabs */}
      <div className="flex flex-wrap gap-2 text-sm">
        <FilterLink
          label="All"
          active={!searchParams.status}
          href={buildHref(searchParams, { status: undefined, page: undefined })}
        />
        {SITE_LEAD_STATUSES.map((s) => (
          <FilterLink
            key={s}
            label={STATUS_LABELS[s] ?? s}
            active={searchParams.status === s}
            href={buildHref(searchParams, { status: s, page: undefined })}
          />
        ))}
        <span className="ml-2 border-l border-border pl-2" />
        <FilterLink
          label={searchParams.archived === "1" ? "Hide archived" : "Show archived"}
          active={searchParams.archived === "1"}
          href={
            searchParams.archived === "1"
              ? buildHref(searchParams, { archived: undefined, page: undefined })
              : buildHref(searchParams, { archived: "1", page: undefined })
          }
        />
      </div>

      {/* Search + service dropdown */}
      <form action="/dashboard/site-leads" method="get" className="flex flex-wrap gap-2">
        <input
          name="q"
          defaultValue={searchParams.q ?? ""}
          placeholder="Search name, email, phone, city…"
          className="flex-1 min-w-[200px] rounded-md border border-border bg-background px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
        />
        <select
          name="service"
          defaultValue={searchParams.service ?? ""}
          className="rounded-md border border-border bg-background px-3 py-1.5 text-sm"
        >
          <option value="">All services</option>
          {SERVICE_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        {searchParams.status && <input type="hidden" name="status" value={searchParams.status} />}
        {searchParams.archived && <input type="hidden" name="archived" value={searchParams.archived} />}
        <button type="submit" className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted">
          Apply
        </button>
        {(searchParams.q || searchParams.service) && (
          <Link
            href={buildHref(searchParams, { q: undefined, service: undefined, page: undefined })}
            className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted"
          >
            Clear
          </Link>
        )}
      </form>

      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="min-w-full text-sm">
          <thead className="bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="px-3 py-2">Received</th>
              <th className="px-3 py-2">Name</th>
              <th className="px-3 py-2">Phone</th>
              <th className="px-3 py-2">Email</th>
              <th className="px-3 py-2">Service</th>
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2">Location</th>
            </tr>
          </thead>
          <tbody>
            {(rows ?? []).map((r) => {
              const services = formatServiceType(r.service_type as string | null);
              return (
                <tr key={r.id} className="border-t border-border hover:bg-muted/30">
                  <td className="px-3 py-2 text-xs">
                    <div>{formatDate(r.created_at)}</div>
                    <div className="text-muted-foreground">{formatTime(r.created_at)}</div>
                  </td>
                  <td className="px-3 py-2">
                    <Link href={`/dashboard/site-leads/${r.id}`} className="hover:underline">
                      {[r.first_name, r.last_name].filter(Boolean).join(" ") || "—"}
                    </Link>
                  </td>
                  <td className="px-3 py-2 font-mono text-xs">
                    {formatPhone(r.phone_normalized) || r.phone_raw || "—"}
                  </td>
                  <td className="px-3 py-2 text-xs">{r.email ?? "—"}</td>
                  <td className="px-3 py-2 text-xs">
                    {services.length === 0 ? "—" : services.join(", ")}
                  </td>
                  <td className="px-3 py-2">
                    <span className={statusBadgeClass(r.lead_status as string)}>
                      {statusLabel(r.lead_status as string)}
                    </span>
                    {r.lead_status === "abandoned_request" && r.abandon_step && (
                      <div className="mt-0.5 text-[10px] text-muted-foreground">
                        at {formatAbandonStep(r.abandon_step as string)}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2 text-xs">
                    {[r.city, r.state].filter(Boolean).join(", ") || "—"}
                  </td>
                </tr>
              );
            })}
            {(!rows || rows.length === 0) && (
              <tr>
                <td colSpan={7} className="px-3 py-12 text-center text-muted-foreground">
                  No site leads yet. Once a form submission comes in via the bcma widget,
                  it&apos;ll land here.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {totalPages > 1 && (
        <div className="flex items-center justify-end gap-2 text-sm">
          <Link
            href={buildHref(searchParams, { page: String(Math.max(1, page - 1)) })}
            className={
              page === 1
                ? "pointer-events-none opacity-40"
                : "rounded-md border border-border px-3 py-1 hover:bg-muted"
            }
          >
            Prev
          </Link>
          <span className="text-muted-foreground">
            Page {page} of {totalPages}
          </span>
          <Link
            href={buildHref(searchParams, { page: String(Math.min(totalPages, page + 1)) })}
            className={
              page === totalPages
                ? "pointer-events-none opacity-40"
                : "rounded-md border border-border px-3 py-1 hover:bg-muted"
            }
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

function buildHref(current: SearchParams, patch: Partial<SearchParams>): string {
  const merged: SearchParams = { ...current, ...patch };
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(merged)) {
    if (v) q.set(k, v);
  }
  const qs = q.toString();
  return qs ? `/dashboard/site-leads?${qs}` : "/dashboard/site-leads";
}
