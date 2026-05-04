import { createSupabaseServer } from "@/lib/supabase/server";
import { SpendForm } from "@/components/SpendForm";

export const dynamic = "force-dynamic";

export default async function SpendPage() {
  const supabase = createSupabaseServer();

  const [{ data: spend }, { data: sources }] = await Promise.all([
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
  ]);

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Marketing spend</h1>
        <p className="text-sm text-muted-foreground">
          Manual spend entries by source and period. API-pulled spend (Phase 4) lands here
          automatically.
        </p>
      </header>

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
