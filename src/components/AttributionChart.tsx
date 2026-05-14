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

export interface AttributionChartDatum {
  source: string;
  count: number;
  value: number;
}

interface Props {
  data: AttributionChartDatum[];
  title: string;
  /** Legend/tooltip label for the count series (e.g. "Jobs", "Quotes"). */
  countLabel: string;
  /** Legend/tooltip label for the dollar series (e.g. "Revenue", "Quote value"). */
  valueLabel: string;
  /** Bar fill for the dollar series. */
  valueColor: string;
  /** Bar fill for the count series. */
  countColor: string;
  emptyMessage: string;
}

/**
 * Dual-axis bar chart of a count + a dollar total per attribution source.
 * Left axis = dollars, right axis = count. Caller does the aggregation and
 * passes already-summed { source, count, value } rows; this component just
 * drops empty rows and sorts by value descending.
 */
export function AttributionChart({
  data,
  title,
  countLabel,
  valueLabel,
  valueColor,
  countColor,
  emptyMessage,
}: Props) {
  const rows = data
    .filter((r) => r.count > 0 || r.value > 0)
    .sort((a, b) => b.value - a.value);

  return (
    <div className="rounded-lg border border-border p-4">
      <h2 className="mb-3 text-base font-medium">{title}</h2>
      {rows.length === 0 ? (
        <div className="py-12 text-center text-sm text-muted-foreground">
          {emptyMessage}
        </div>
      ) : (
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
              yAxisId="value"
              tickFormatter={(v: number) => `$${(v / 1000).toLocaleString()}k`}
              tick={{ fontSize: 11 }}
              width={56}
            />
            <YAxis
              yAxisId="count"
              orientation="right"
              allowDecimals={false}
              tick={{ fontSize: 11 }}
              width={36}
            />
            <Tooltip
              formatter={(value: number, name: string) =>
                name === valueLabel
                  ? [`$${Number(value).toLocaleString()}`, name]
                  : [Number(value).toLocaleString(), name]
              }
              labelClassName="font-medium"
              contentStyle={{ fontSize: 12, borderRadius: 8 }}
            />
            <Legend wrapperStyle={{ fontSize: 12 }} />
            <Bar yAxisId="value" dataKey="value" name={valueLabel} fill={valueColor} radius={[3, 3, 0, 0]} />
            <Bar yAxisId="count" dataKey="count" name={countLabel} fill={countColor} radius={[3, 3, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      )}
    </div>
  );
}
