import { createSupabaseServer } from "@/lib/supabase/server";
import { SpendForm } from "@/components/SpendForm";
import {
  SpendVsRevenueChart,
  type SpendVsRevenueDatum,
} from "@/components/SpendVsRevenueChart";

export const dynamic = "force-dynamic";

const MONTH_LABEL = new Intl.DateTimeFormat("en-US", {
  month: "short",
  year: "2-digit",
});

/** "2026-05" key + "May '26" label from a YYYY-MM-DD string. */
function monthFromDateString(d: string | null | undefined): { key: string; label: string } | null {
  if (!d) return null;
  // Take YYYY-MM from the front — robust against ISO or date-only strings.
  const key = d.slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(key)) return null;
  const [y, m] = key.split("-").map((n) => Number.parseInt(n, 10));
  if (!Number.isFinite(y) || !Number.isFinite(m)) return null;
  // Use UTC date construction so the month label doesn't shift across TZs.
  const label = MONTH_LABEL.format(new Date(Date.UTC(y, m - 1, 1)));
  return { key, label };
}

export default async function SpendPage() {
  const supabase = createSupabaseServer();

  // Page reads — original table data + the inputs for the spend-vs-revenue chart.
  const [
    { data: spend },
    { data: sources },
    { data: allSpend },
    { data: convertedQuotes },
  ] = await Promise.all([
    supabase
      .from("marketing_spend")
      .select("*, lead_sources:lead_source_id(slug, display_name)")
      .order("period_start", { ascending: false })
      .limit(200),
    supabase
      .from("lead_sources")
      .select("slug, display_name")
      .eq("is_active", true)
      .order("display_name"),
    supabase
      .from("marketing_spend")
      .select("period_start, spend_amount")
      .range(0, 9999),
    supabase
      .from("jobber_quotes")
      .select("converted_date, total")
      .eq("status", "Converted")
      .not("converted_date", "is", null)
      .range(0, 9999),
  ]);

  // ---- Build monthly buckets for the chart ---------------------------------
  type Bucket = { key: string; label: string; spend: number; revenue: number };
  const byMonth = new Map<string, Bucket>();
  const touch = (key: string, label: string): Bucket => {
    const cur = byMonth.get(key);
    if (cur) return cur;
    const fresh = { key, label, spend: 0, revenue: 0 };
    byMonth.set(key, fresh);
    return fresh;
  };
  for (const s of allSpend ?? []) {
    const m = monthFromDateString(s.period_start as string | null);
    if (!m) continue;
    touch(m.key, m.label).spend += Number(s.spend_amount ?? 0);
  }
  for (const q of convertedQuotes ?? []) {
    const m = monthFromDateString(q.converted_date as string | null);
    if (!m) continue;
    touch(m.key, m.label).revenue += Number(q.total ?? 0);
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

      <SpendVsRevenueChart data={chartData} />

      <section className="rounded-lg border border-border p-6">
        <h2 className="mb-3 text-sm font-medium">Add spend entry</h2>
        <SpendForm sources={sources ?? []} />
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
