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
import type { TooltipProps } from "recharts";

export interface SpendVsRevenueDatum {
  /** "2026-05" — sortable. */
  monthKey: string;
  /** "May '26" — display label. */
  monthLabel: string;
  spend: number;
  revenue: number;
}

interface Props {
  data: SpendVsRevenueDatum[];
  /** When a source filter is applied, shown in the chart title (e.g. "Google Ads"). */
  filterLabel?: string | null;
}

const SPEND_COLOR = "hsl(14 88% 55%)"; // warm orange — money out
const REVENUE_COLOR = "hsl(142.1 76.2% 36.3%)"; // green — money in (matches app accent)

function ChartTooltip({ active, payload, label }: TooltipProps<number, string>) {
  if (!active || !payload || payload.length === 0) return null;
  const d = payload[0]?.payload as SpendVsRevenueDatum | undefined;
  if (!d) return null;
  const profit = d.revenue - d.spend;
  const roi = d.spend > 0 ? (d.revenue / d.spend).toFixed(2) : null;
  return (
    <div className="rounded-lg border border-border bg-background px-3 py-2 text-xs shadow-sm">
      <div className="font-medium">{label}</div>
      <div className="mt-0.5 text-muted-foreground">
        Revenue: ${d.revenue.toLocaleString()}
      </div>
      <div className="text-muted-foreground">Spend: ${d.spend.toLocaleString()}</div>
      <div className={profit >= 0 ? "text-emerald-600" : "text-red-600"}>
        Net: ${profit.toLocaleString()}
        {roi ? ` · ${roi}x ROI` : ""}
      </div>
    </div>
  );
}

/**
 * Monthly spend (marketing_spend.spend_amount, bucketed by period_start) vs
 * revenue (won jobber_quotes.total, bucketed by converted_date). Single $
 * axis, two bars per month side by side.
 */
export function SpendVsRevenueChart({ data, filterLabel }: Props) {
  const rows = [...data].sort((a, b) => a.monthKey.localeCompare(b.monthKey));
  const title = filterLabel
    ? `Monthly spend vs. revenue — ${filterLabel}`
    : "Monthly spend vs. revenue";

  return (
    <div className="rounded-lg border border-border p-4">
      <h2 className="mb-1 text-base font-medium">{title}</h2>
      {rows.length === 0 ? (
        <div className="py-12 text-center text-sm text-muted-foreground">
          No spend or revenue data yet. Add a spend entry, or import some Jobber
          quotes with a Converted status.
        </div>
      ) : (
        <>
          <p className="mb-3 text-xs text-muted-foreground">
            Spend = total marketing spend bucketed by period start. Revenue = total
            of converted Jobber quotes bucketed by conversion date.
          </p>
          <ResponsiveContainer width="100%" height={340}>
            <BarChart data={rows} margin={{ top: 16, right: 16, bottom: 32, left: 8 }}>
              <CartesianGrid
                strokeDasharray="3 3"
                stroke="hsl(214.3 31.8% 91.4%)"
                vertical={false}
              />
              <XAxis dataKey="monthLabel" tick={{ fontSize: 11 }} />
              <YAxis
                tickFormatter={(v: number) =>
                  v >= 1000 ? `$${(v / 1000).toLocaleString()}k` : `$${v}`
                }
                tick={{ fontSize: 11 }}
                width={56}
              />
              <Tooltip content={ChartTooltip} cursor={{ fill: "hsl(210 40% 96.1%)" }} />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <Bar
                dataKey="spend"
                name="Spend"
                fill={SPEND_COLOR}
                radius={[3, 3, 0, 0]}
              />
              <Bar
                dataKey="revenue"
                name="Revenue"
                fill={REVENUE_COLOR}
                radius={[3, 3, 0, 0]}
              />
            </BarChart>
          </ResponsiveContainer>
        </>
      )}
    </div>
  );
}
