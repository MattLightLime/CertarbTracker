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

export interface SpendVsRevenueBySourceDatum {
  source: string;
  spend: number;
  revenue: number;
}

interface Props {
  data: SpendVsRevenueBySourceDatum[];
  /** Label for the selected time window, shown in the title (e.g. "Current month"). */
  rangeLabel: string;
}

const SPEND_COLOR = "hsl(14 88% 55%)"; // warm orange — money out
const REVENUE_COLOR = "hsl(142.1 76.2% 36.3%)"; // green — money in

function ChartTooltip({ active, payload, label }: TooltipProps<number, string>) {
  if (!active || !payload || payload.length === 0) return null;
  const d = payload[0]?.payload as SpendVsRevenueBySourceDatum | undefined;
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
 * Per-source comparison: spend vs. revenue for every source in the selected
 * time window, side-by-side. Sources with zero spend AND zero revenue are
 * dropped; the rest sort by spend+revenue descending so the biggest movers
 * sit leftmost.
 */
export function SpendVsRevenueBySourceChart({ data, rangeLabel }: Props) {
  const rows = data
    .filter((r) => r.spend > 0 || r.revenue > 0)
    .sort((a, b) => b.spend + b.revenue - (a.spend + a.revenue));

  return (
    <div className="rounded-lg border border-border p-4">
      <h2 className="mb-1 text-base font-medium">
        Spend vs. revenue by source — {rangeLabel}
      </h2>
      {rows.length === 0 ? (
        <div className="py-12 text-center text-sm text-muted-foreground">
          No spend or revenue in this window.
        </div>
      ) : (
        <ResponsiveContainer width="100%" height={340}>
          <BarChart data={rows} margin={{ top: 16, right: 16, bottom: 64, left: 8 }}>
            <CartesianGrid
              strokeDasharray="3 3"
              stroke="hsl(214.3 31.8% 91.4%)"
              vertical={false}
            />
            <XAxis
              dataKey="source"
              angle={-35}
              textAnchor="end"
              interval={0}
              height={64}
              tick={{ fontSize: 11 }}
            />
            <YAxis
              tickFormatter={(v: number) =>
                v >= 1000 ? `$${(v / 1000).toLocaleString()}k` : `$${v}`
              }
              tick={{ fontSize: 11 }}
              width={56}
            />
            <Tooltip content={ChartTooltip} cursor={{ fill: "hsl(210 40% 96.1%)" }} />
            <Legend wrapperStyle={{ fontSize: 12 }} />
            <Bar dataKey="spend" name="Spend" fill={SPEND_COLOR} radius={[3, 3, 0, 0]} />
            <Bar dataKey="revenue" name="Revenue" fill={REVENUE_COLOR} radius={[3, 3, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      )}
    </div>
  );
}
