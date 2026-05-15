import { createSupabaseServer } from "@/lib/supabase/server";
import { SpendForm } from "@/components/SpendForm";
import {
  SpendVsRevenueChart,
  type SpendVsRevenueDatum,
} from "@/components/SpendVsRevenueChart";
import {
  SpendVsRevenueBySourceChart,
  type SpendVsRevenueBySourceDatum,
} from "@/components/SpendVsRevenueBySourceChart";
import { SourceFilter } from "@/components/SourceFilter";
import { RangeFilter, type RangeKey } from "@/components/RangeFilter";
import { resolveSource, canonicalizeSourceName } from "@/lib/attribution/resolve";

export const dynamic = "force-dynamic";

const MONTH_LABEL = new Intl.DateTimeFormat("en-US", {
  month: "short",
  year: "2-digit",
});

interface SearchParams {
  source?: string;
  range?: string;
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

/**
 * Resolve the date range searchParam to a window (UTC, date-only strings for
 * Postgres `date` columns) and a human label. `to` is exclusive.
 */
function resolveDateWindow(range: string | undefined): {
  from: string | null;
  to: string | null;
  label: string;
  key: RangeKey;
} {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const toIso = (d: Date) => d.toISOString().slice(0, 10);
  const startOfMonth = new Date(Date.UTC(y, m, 1));

  const r = (range as RangeKey | undefined) ?? "current_month";
  switch (r) {
    case "last_month": {
      const start = new Date(Date.UTC(y, m - 1, 1));
      return { from: toIso(start), to: toIso(startOfMonth), label: "Last month", key: "last_month" };
    }
    case "3mo": {
      const start = new Date(Date.UTC(y, m - 2, 1));
      return { from: toIso(start), to: null, label: "Last 3 months", key: "3mo" };
    }
    case "12mo": {
      const start = new Date(Date.UTC(y - 1, m + 1, 1));
      return { from: toIso(start), to: null, label: "Last 12 months", key: "12mo" };
    }
    case "all":
      return { from: null, to: null, label: "All time", key: "all" };
    case "current_month":
    default:
      return { from: toIso(startOfMonth), to: null, label: "Current month", key: "current_month" };
  }
}

export default async function SpendPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const supabase = createSupabaseServer();

  const dateWindow = resolveDateWindow(searchParams.range);

  // ---- Active lead_sources + alias-collapsed dropdown options -------------
  const { data: sources } = await supabase
    .from("lead_sources")
    .select("id, slug, display_name")
    .eq("is_active", true)
    .order("display_name");

  const slugToDisplay = new Map<string, string>(
    (sources ?? []).map((s) => [s.slug as string, s.display_name as string]),
  );

  // Group sources by canonical name (HomePros + Money Savers → "HomePros…";
  // google_* → "Google"). Keep all ids per group for the `.in(...)` spend filter.
  const canonicalGroups = new Map<string, { slug: string; ids: string[] }>();
  for (const s of sources ?? []) {
    const canonical = canonicalizeSourceName(s.display_name as string);
    const existing = canonicalGroups.get(canonical);
    if (existing) {
      existing.ids.push(s.id as string);
    } else {
      canonicalGroups.set(canonical, { slug: s.slug as string, ids: [s.id as string] });
    }
  }
  const filterOptions = [...canonicalGroups.entries()]
    .map(([display_name, g]) => ({ slug: g.slug, display_name }))
    .sort((a, b) => a.display_name.localeCompare(b.display_name));

  // ---- Resolve the source filter (expands to ALL ids in the alias group) --
  const filterSlug = searchParams.source ?? null;
  let filterSourceIds: string[] = [];
  let filterCanonical: string | null = null;
  if (filterSlug) {
    const picked = (sources ?? []).find((s) => s.slug === filterSlug);
    if (picked) {
      filterCanonical = canonicalizeSourceName(picked.display_name as string);
      filterSourceIds = canonicalGroups.get(filterCanonical)?.ids ?? [];
    }
  }

  // ---- Spend table (latest 200, unfiltered) -------------------------------
  const { data: spend } = await supabase
    .from("marketing_spend")
    .select("*, lead_sources:lead_source_id(slug, display_name)")
    .order("period_start", { ascending: false })
    .limit(200);

  // ---- Spend rows for the charts (date-windowed; source-filtered for the
  //      monthly trend, kept all-source for the per-source comparison) ------
  let spendChartQuery = supabase
    .from("marketing_spend")
    .select("period_start, spend_amount, lead_source_id")
    .range(0, 9999);
  if (dateWindow.from) spendChartQuery = spendChartQuery.gte("period_start", dateWindow.from);
  if (dateWindow.to) spendChartQuery = spendChartQuery.lt("period_start", dateWindow.to);
  const { data: windowSpend } = await spendChartQuery;

  // ---- Converted quotes in window (per-quote source resolution) -----------
  let quotesQuery = supabase
    .from("jobber_quotes")
    .select(
      "converted_date, total, lead_source_raw, lead_quote_matches(status, leads:lead_id(lead_sources:lead_source_id(display_name)))",
    )
    .eq("status", "Converted")
    .not("converted_date", "is", null)
    .range(0, 9999);
  if (dateWindow.from) quotesQuery = quotesQuery.gte("converted_date", dateWindow.from);
  if (dateWindow.to) quotesQuery = quotesQuery.lt("converted_date", dateWindow.to);
  const { data: windowQuotes } = await quotesQuery;

  // Per-quote attribution (canonical name).
  type QuoteWithAttr = {
    converted_date?: string;
    total?: number | string | null;
    canonical: string;
  };
  const attributed: QuoteWithAttr[] = (windowQuotes ?? []).map((q) => {
    const matches =
      (q as unknown as {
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
    return {
      converted_date: (q as { converted_date?: string }).converted_date,
      total: (q as { total?: number | string | null }).total,
      canonical: resolved.name,
    };
  });

  // ---- Build monthly chart data (respects source filter) ------------------
  type Bucket = { key: string; label: string; spend: number; revenue: number };
  const byMonth = new Map<string, Bucket>();
  const touchMonth = (key: string, label: string): Bucket => {
    const cur = byMonth.get(key);
    if (cur) return cur;
    const fresh = { key, label, spend: 0, revenue: 0 };
    byMonth.set(key, fresh);
    return fresh;
  };
  for (const s of windowSpend ?? []) {
    if (filterSourceIds.length > 0 && !filterSourceIds.includes(s.lead_source_id as string))
      continue;
    const m = monthFromDateString(s.period_start as string | null);
    if (!m) continue;
    touchMonth(m.key, m.label).spend += Number(s.spend_amount ?? 0);
  }
  for (const q of attributed) {
    if (filterCanonical && q.canonical !== filterCanonical) continue;
    const m = monthFromDateString(q.converted_date);
    if (!m) continue;
    touchMonth(m.key, m.label).revenue += Number(q.total ?? 0);
  }
  const monthlyData: SpendVsRevenueDatum[] = [...byMonth.values()].map((b) => ({
    monthKey: b.key,
    monthLabel: b.label,
    spend: b.spend,
    revenue: b.revenue,
  }));

  // ---- Build per-source chart data (ignores source filter — shows all) ----
  type SourceBucket = { source: string; spend: number; revenue: number };
  const bySource = new Map<string, SourceBucket>();
  const touchSource = (source: string): SourceBucket => {
    const cur = bySource.get(source);
    if (cur) return cur;
    const fresh = { source, spend: 0, revenue: 0 };
    bySource.set(source, fresh);
    return fresh;
  };
  // Build a id → canonical map for spend rows.
  const idToCanonical = new Map<string, string>();
  for (const [canonical, group] of canonicalGroups) {
    for (const id of group.ids) idToCanonical.set(id, canonical);
  }
  for (const s of windowSpend ?? []) {
    const canonical = idToCanonical.get(s.lead_source_id as string) ?? "Other";
    touchSource(canonical).spend += Number(s.spend_amount ?? 0);
  }
  for (const q of attributed) {
    touchSource(q.canonical).revenue += Number(q.total ?? 0);
  }
  const bySourceData: SpendVsRevenueBySourceDatum[] = [...bySource.values()];

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Marketing spend</h1>
        <p className="text-sm text-muted-foreground">
          Manual spend entries by source and period. API-pulled spend (Phase 4) lands here
          automatically.
        </p>
      </header>

      <div className="flex flex-wrap items-center gap-4">
        <RangeFilter current={searchParams.range as RangeKey | null} basePath="/dashboard/spend" />
        <SourceFilter
          options={filterOptions}
          current={filterSlug}
          basePath="/dashboard/spend"
        />
      </div>

      <SpendVsRevenueBySourceChart data={bySourceData} rangeLabel={dateWindow.label} />

      <SpendVsRevenueChart data={monthlyData} filterLabel={filterCanonical} />

      <section className="rounded-lg border border-border p-6">
        <h2 className="mb-3 text-sm font-medium">Add spend entry</h2>
        <SpendForm
          sources={(sources ?? []).map((s) => ({
            slug: s.slug as string,
            display_name: s.display_name as string,
          }))}
        />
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
