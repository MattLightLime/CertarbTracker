"use client";

import {
  Bar,
  BarChart,
  CartesianGrid,
  LabelList,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { TooltipProps } from "recharts";

export interface AttributionChartDatum {
  source: string;
  count: number;
  value: number;
}

interface Props {
  data: AttributionChartDatum[];
  title: string;
  /** Noun for the count, used in the tooltip (e.g. "jobs", "quotes"). */
  countLabel: string;
  /** Label for the dollar value, used in the tooltip (e.g. "Revenue"). */
  valueLabel: string;
  /** Bar fill for the dollar series. */
  valueColor: string;
  emptyMessage: string;
}

interface CountLabelProps {
  x?: string | number;
  y?: string | number;
  width?: string | number;
  height?: string | number;
  value?: string | number;
}

const num = (v: string | number | undefined, fallback = 0): number => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
};

/**
 * Renders the count as a highlighted white pill inside (near the top of) each
 * revenue bar. Falls back to sitting just above the bar when the bar is too
 * short to hold the pill.
 */
function CountPill(fill: string) {
  function Pill(props: CountLabelProps) {
    if (props.value == null) return null;
    const x = num(props.x);
    const y = num(props.y);
    const width = num(props.width);
    const height = num(props.height);
    const text = String(props.value);
    const cx = x + width / 2;
    const pillH = 17;
    const pillW = Math.max(20, text.length * 7 + 12);
    const fitsInside = height > pillH + 6;
    const cy = fitsInside ? y + pillH / 2 + 4 : y - pillH / 2 - 2;
    return (
      <g>
        <rect
          x={cx - pillW / 2}
          y={cy - pillH / 2}
          width={pillW}
          height={pillH}
          rx={8}
          fill="#ffffff"
          stroke={fill}
          strokeWidth={1}
        />
        <text
          x={cx}
          y={cy}
          textAnchor="middle"
          dominantBaseline="central"
          fontSize={11}
          fontWeight={700}
          fill={fill}
        >
          {text}
        </text>
      </g>
    );
  }
  return Pill;
}

function makeTooltip(countLabel: string, valueLabel: string) {
  function ChartTooltip({ active, payload }: TooltipProps<number, string>) {
    if (!active || !payload || payload.length === 0) return null;
    const d = payload[0].payload as AttributionChartDatum | undefined;
    if (!d) return null;
    return (
      <div className="rounded-lg border border-border bg-background px-3 py-2 text-xs shadow-sm">
        <div className="font-medium">{d.source}</div>
        <div className="mt-0.5 text-muted-foreground">
          {valueLabel}: ${d.value.toLocaleString()}
        </div>
        <div className="text-muted-foreground">
          {d.count.toLocaleString()} {countLabel}
        </div>
      </div>
    );
  }
  return ChartTooltip;
}

/**
 * Single-bar-per-source chart: bar height = dollar value, with the count
 * rendered as a highlighted pill inside the bar. Caller does the aggregation
 * and passes already-summed { source, count, value } rows; this component
 * drops empty rows and sorts by value descending.
 */
export function AttributionChart({
  data,
  title,
  countLabel,
  valueLabel,
  valueColor,
  emptyMessage,
}: Props) {
  const rows = data
    .filter((r) => r.count > 0 || r.value > 0)
    .sort((a, b) => b.value - a.value);

  return (
    <div className="rounded-lg border border-border p-4">
      <h2 className="mb-1 text-base font-medium">{title}</h2>
      {rows.length === 0 ? (
        <div className="py-12 text-center text-sm text-muted-foreground">
          {emptyMessage}
        </div>
      ) : (
        <>
          <p className="mb-3 text-xs text-muted-foreground">
            Bar height is {valueLabel.toLowerCase()}; the pill shows {countLabel} count.
          </p>
          <ResponsiveContainer width="100%" height={340}>
            <BarChart data={rows} margin={{ top: 16, right: 16, bottom: 64, left: 8 }}>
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
                tickFormatter={(v: number) => `$${(v / 1000).toLocaleString()}k`}
                tick={{ fontSize: 11 }}
                width={56}
              />
              <Tooltip
                content={makeTooltip(countLabel, valueLabel)}
                cursor={{ fill: "hsl(210 40% 96.1%)" }}
              />
              <Bar dataKey="value" name={valueLabel} fill={valueColor} radius={[3, 3, 0, 0]}>
                <LabelList dataKey="count" content={CountPill(valueColor)} />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </>
      )}
    </div>
  );
}
