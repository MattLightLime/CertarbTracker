import { createSupabaseServer } from "@/lib/supabase/server";
import { SpendForm } from "@/components/SpendForm";
import {
  SpendVsRevenueChart,
  type SpendVsRevenueDatum,
} from "@/components/SpendVsRevenueChart";
import { SourceFilter } from "@/components/SourceFilter";
import { resolveSource, canonicalizeSourceName } from "@/lib/attribution/resolve";

export const dynamic = "force-dynamic";

const MONTH_LABEL = new Intl.DateTimeFormat("en-US", {
  month: "short",
  year: "2-digit",
});

interface SearchParams {
  source?: string;
}

/** "2026-05" key + "May '26" label from a YYYY-MM-DD string. */
function monthFromDateString(d: string | null | undefined): { key: string; label: string } | null {
  if (!d) return null;
  const key = d.slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(key)) return null;
  const [y, m] = key.split("-").map((n) => Number.parseInt(n, 10));
  if (!Number.isFinite(y) || !Number.isFinite(m)) return null;
  const label = MONTH_LABEL.format(new Date(Date.UTC(y, m - 1, 1)));
  return { key, label };
}

export default async function SpendPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const supabase = createSupabaseServer();

  // ---- Resolve the source filter -----------------------------------------
  // URL value is a slug (any slug within an alias group works — we expand it
  // to ALL lead_source ids that canonicalize to the same display name, so
  // e.g. picking "Google" matches google_ads, google_lsa, google_my_business
  // simultaneously for the spend `.in(...)` filter.
  const filterSlug = searchParams.source ?? null;
  let filterSourceIds: string[] = [];
  let filterCanonical: string | null = null;

  const { data: sources } = await supabase
    .from("lead_sources")
    .select("id, slug, display_name")
    .eq("is_active", true)
    .order("display_name");

  // Map slug → display_name for resolveSource + alias-collapsed dropdown.
  const slugToDisplay = new Map<string, string>(
    (sources ?? []).map((s) => [s.slug as string, s.display_name as string]),
  );
  // Collapse aliases (HomePros == Money Savers; google_* → Google) into one
  // dropdown option keyed by canonical name. Keep the first slug seen as the
  // option's value — any sibling slug in the group resolves the same filter.
  const canonicalToFirstSlug = new Map<string, { slug: string; display_name: string }>();
  for (const s of sources ?? []) {
    const canonical = canonicalizeSourceName(s.display_name as string);
    if (!canonicalToFirstSlug.has(canonical)) {
      canonicalToFirstSlug.set(canonical, {
        slug: s.slug as string,
        display_name: canonical,
      });
    }
  }
  const filterOptions = [...canonicalToFirstSlug.values()].sort((a, b) =>
    a.display_name.localeCompare(b.display_name),
  );

  if (filterSlug) {
    const picked = (sources ?? []).find((s) => s.slug === filterSlug);
    if (picked) {
      filterCanonical = canonicalizeSourceName(picked.display_name as string);
      // Expand to every source whose canonical name matches — handles alias
      // groups like Google (3 sources) and HomePros (1 source, but harmless).
      filterSourceIds = (sources ?? [])
        .filter(
          (s) => canonicalizeSourceName(s.display_name as string) === filterCanonical,
        )
        .map((s) => s.id as string);
    }
  }

  // ---- Spend rows for the table (unfiltered, latest 200) -----------------
  const { data: spend } = await supabase
    .from("marketing_spend")
    .select("*, lead_sources:lead_source_id(slug, display_name)")
    .order("period_start", { ascending: false })
    .limit(200);

  // ---- Spend rows for the chart (filtered by source if set) ---------------
  let spendQuery = supabase
    .from("marketing_spend")
    .select("period_start, spend_amount, lead_source_id")
    .range(0, 9999);
  if (filterSourceIds.length > 0) {
    spendQuery = spendQuery.in("lead_source_id", filterSourceIds);
  }
  const { data: chartSpend } = await spendQuery;

  // ---- Converted quotes for the chart — pull with attribution join so we
  //      can resolve each quote's source the same way the attribution chart
  //      does (real match first, Jobber tag fallback, then "Other"). -------
  const { data: convertedQuotes } = await supabase
    .from("jobber_quotes")
    .select(
      "converted_date, total, lead_source_raw, lead_quote_matches(status, leads:lead_id(lead_sources:lead_source_id(display_name)))",
    )
    .eq("status", "Converted")
    .not("converted_date", "is", null)
    .range(0, 9999);

  // ---- Build monthly buckets ----------------------------------------------
  type Bucket = { key: string; label: string; spend: number; revenue: number };
  const byMonth = new Map<string, Bucket>();
  const touch = (key: string, label: string): Bucket => {
    const cur = byMonth.get(key);
    if (cur) return cur;
    const fresh = { key, label, spend: 0, revenue: 0 };
    byMonth.set(key, fresh);
    return fresh;
  };

  for (const s of chartSpend ?? []) {
    const m = monthFromDateString(s.period_start as string | null);
    if (!m) continue;
    touch(m.key, m.label).spend += Number(s.spend_amount ?? 0);
  }

  // Revenue: per-quote resolveSource. When a filter is active, only include
  // quotes whose resolved source name matches the filter's canonical.
  for (const q of convertedQuotes ?? []) {
    const m = monthFromDateString((q as { converted_date?: string }).converted_date);
    if (!m) continue;
    const matches = (q as unknown as {
      lead_quote_matches?: Array<{
        status: string;
        leads: { lead_sources?: { display_name: string } | null } | null;
      }>;
    }).lead_quote_matches ?? [];
    const activeMatch = matches.find((mm) => mm.status !== "rejected");
    const resolved = resolveSource(
      (q as { lead_source_raw?: string | null }).lead_source_raw ?? null,
      activeMatch?.leads?.lead_sources?.display_name ?? null,
      slugToDisplay,
    );
    if (filterCanonical && resolved.name !== filterCanonical) continue;
    touch(m.key, m.label).revenue += Number((q as { total?: number | string | null }).total ?? 0);
  }

  const chartData: SpendVsRevenueDatum[] = [...byMonth.values()].map((b) => ({
    monthKey: b.key,
    monthLabel: b.label,
    spend: b.spend,
    revenue: b.revenue,
  }));

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Marketing spend</h1>
        <p className="text-sm text-muted-foreground">
          Manual spend entries by source and period. API-pulled spend (Phase 4) lands here
          automatically.
        </p>
      </header>

      <div className="flex items-center justify-between">
        <SourceFilter
          options={filterOptions}
          current={filterSlug}
          basePath="/dashboard/spend"
        />
        {filterCanonical && (
          <span className="text-xs text-muted-foreground">
            Revenue attributed via real lead match or Jobber tag (display-only).
          </span>
        )}
      </div>

      <SpendVsRevenueChart data={chartData} filterLabel={filterCanonical} />

      <section className="rounded-lg border border-border p-6">
        <h2 className="mb-3 text-sm font-medium">Add spend entry</h2>
        <SpendForm sources={(sources ?? []).map((s) => ({ slug: s.slug as string, display_name: s.display_name as string }))} />
      </section>

      <section>
        <h2 className="mb-3 text-sm font-medium">Recent entries</h2>
        <div className="overflow-x-auto rounded-lg border border-border">
          <table className="min-w-full text-sm">
            <thead className="bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-3 py-2">Source</th>
                <th className="px-3 py-2">Period</th>
                <th className="px-3 py-2 text-right">Spend</th>
                <th className="px-3 py-2 text-right">Impressions</th>
                <th className="px-3 py-2 text-right">Clicks</th>
                <th className="px-3 py-2">Data source</th>
              </tr>
            </thead>
            <tbody>
              {(spend ?? []).map((s) => {
                const src = (s as unknown as { lead_sources?: { display_name?: string } | null }).lead_sources;
                return (
                  <tr key={s.id} className="border-t border-border">
                    <td className="px-3 py-2">{src?.display_name ?? "—"}</td>
                    <td className="px-3 py-2 text-xs text-muted-foreground">
                      {s.period_start} → {s.period_end} ({s.period_type})
                    </td>
                    <td className="px-3 py-2 text-right">${Number(s.spend_amount).toLocaleString()}</td>
                    <td className="px-3 py-2 text-right">{s.impressions ?? "—"}</td>
                    <td className="px-3 py-2 text-right">{s.clicks ?? "—"}</td>
                    <td className="px-3 py-2 text-xs">{s.data_source ?? "—"}</td>
                  </tr>
                );
              })}
              {(!spend || spend.length === 0) && (
                <tr>
                  <td colSpan={6} className="px-3 py-8 text-center text-muted-foreground">
                    No spend entries yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
