import { createSupabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

interface KpiAcc {
  total_leads: number;
  total_quotes: number;
  won_jobs: number;
  won_revenue: number;
}

export default async function DashboardHome() {
  const supabase = createSupabaseServer();

  const { data: rows } = await supabase
    .from("v_attribution_summary")
    .select("total_leads,total_quotes,won_jobs,won_revenue");

  const kpis = (rows ?? []).reduce<KpiAcc>(
    (acc, r) => ({
      total_leads: acc.total_leads + Number(r.total_leads ?? 0),
      total_quotes: acc.total_quotes + Number(r.total_quotes ?? 0),
      won_jobs: acc.won_jobs + Number(r.won_jobs ?? 0),
      won_revenue: acc.won_revenue + Number(r.won_revenue ?? 0),
    }),
    { total_leads: 0, total_quotes: 0, won_jobs: 0, won_revenue: 0 },
  );

  const closeRate =
    kpis.total_quotes > 0 ? (kpis.won_jobs / kpis.total_quotes) * 100 : 0;

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Dashboard</h1>
        <p className="text-sm text-muted-foreground">
          Phase 1 — KPIs from imported Jobber data + matched leads.
        </p>
      </header>

      <section className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Kpi label="Total Leads" value={kpis.total_leads} />
        <Kpi label="Total Quotes" value={kpis.total_quotes} />
        <Kpi label="Won Jobs" value={kpis.won_jobs} />
        <Kpi label="Close Rate" value={`${closeRate.toFixed(1)}%`} hint="Won / quotes" />
        <Kpi
          label="Won Revenue"
          value={`$${kpis.won_revenue.toLocaleString()}`}
        />
      </section>

      <section className="rounded-lg border border-border p-6">
        <h2 className="mb-2 text-base font-medium">Next steps</h2>
        <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          <li>Run the SQL files in <code>supabase/migrations</code> against your Supabase project.</li>
          <li>
            Drop a Jobber Quotes CSV in <strong>Import / Sync</strong> to populate{" "}
            <code>jobber_quotes</code>.
          </li>
          <li>
            Phase 2+ stub routes are in place. Build out matching, then CallRail / GoTo / Ads
            integrations.
          </li>
        </ul>
      </section>
    </div>
  );
}

function Kpi({
  label,
  value,
  hint,
}: {
  label: string;
  value: string | number;
  hint?: string;
}) {
  return (
    <div className="rounded-lg border border-border p-4">
      <div className="text-xs uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      <div className="mt-1 text-2xl font-semibold">{value}</div>
      {hint && <div className="mt-1 text-xs text-muted-foreground">{hint}</div>}
    </div>
  );
}
