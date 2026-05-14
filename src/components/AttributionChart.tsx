"use client";

import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

export interface AttributionChartRow {
  source_name: string | null;
  won_jobs: number | string | null;
  won_revenue: number | string | null;
}

interface ChartDatum {
  source: string;
  jobs: number;
  revenue: number;
}

const REVENUE_COLOR = "hsl(142.1 76.2% 36.3%)"; // app accent (green)
const JOBS_COLOR = "hsl(215.4 60% 52%)"; // slate-blue

/**
 * Dual-axis bar chart of won jobs + won revenue per attribution source.
 * Reads straight from v_attribution_summary rows. Sources with no won jobs
 * AND no revenue are dropped; the rest are sorted by revenue descending.
 */
export function AttributionChart({ data }: { data: AttributionChartRow[] }) {
  const rows: ChartDatum[] = data
    .map((r) => ({
      source: r.source_name ?? "Unattributed",
      jobs: Number(r.won_jobs ?? 0),
      revenue: Number(r.won_revenue ?? 0),
    }))
    .filter((r) => r.jobs > 0 || r.revenue > 0)
    .sort((a, b) => b.revenue - a.revenue);

  if (rows.length === 0) {
    return (
      <div className="rounded-lg border border-border p-8 text-center text-sm text-muted-foreground">
        No won jobs attributed yet. Once Jobber quotes are matched to leads and
        marked Converted, they&apos;ll break down by source here.
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-border p-4">
      <h2 className="mb-3 text-base font-medium">Won jobs &amp; revenue by source</h2>
      <ResponsiveContainer width="100%" height={340}>
        <BarChart data={rows} margin={{ top: 8, right: 16, bottom: 64, left: 8 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="hsl(214.3 31.8% 91.4%)" vertical={false} />
          <XAxis
            dataKey="source"
            angle={-35}
            textAnchor="end"
            interval={0}
            height={64}
            tick={{ fontSize: 11 }}
          />
          <YAxis
            yAxisId="revenue"
            tickFormatter={(v: number) => `$${(v / 1000).toLocaleString()}k`}
            tick={{ fontSize: 11 }}
            width={56}
          />
          <YAxis
            yAxisId="jobs"
            orientation="right"
            allowDecimals={false}
            tick={{ fontSize: 11 }}
            width={36}
          />
          <Tooltip
            formatter={(value: number, name: string) =>
              name === "Revenue"
                ? [`$${Number(value).toLocaleString()}`, name]
                : [Number(value).toLocaleString(), name]
            }
            labelClassName="font-medium"
            contentStyle={{ fontSize: 12, borderRadius: 8 }}
          />
          <Legend wrapperStyle={{ fontSize: 12 }} />
          <Bar yAxisId="revenue" dataKey="revenue" name="Revenue" fill={REVENUE_COLOR} radius={[3, 3, 0, 0]} />
          <Bar yAxisId="jobs" dataKey="jobs" name="Jobs" fill={JOBS_COLOR} radius={[3, 3, 0, 0]} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
