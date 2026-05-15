"use client";

import { useRouter, useSearchParams } from "next/navigation";

export type RangeKey =
  | "current_month"
  | "last_month"
  | "3mo"
  | "12mo"
  | "all";

const RANGE_OPTIONS: Array<{ value: RangeKey; label: string }> = [
  { value: "current_month", label: "Current month" },
  { value: "last_month", label: "Last month" },
  { value: "3mo", label: "Last 3 months" },
  { value: "12mo", label: "Last 12 months" },
  { value: "all", label: "All time" },
];

interface Props {
  /** Current `?range=` value. Treat null/missing as "current_month" (the default). */
  current: RangeKey | null;
  basePath: string;
}

/**
 * Date-range dropdown used by the Marketing Spend page. Defaults to
 * current_month — selecting that omits the `range` param from the URL so the
 * canonical/clean URL is /dashboard/spend with no query string.
 */
export function RangeFilter({ current, basePath }: Props) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const value: RangeKey = current ?? "current_month";

  return (
    <label className="flex items-center gap-2 text-xs text-muted-foreground">
      <span>Date range</span>
      <select
        value={value}
        onChange={(e) => {
          const v = e.target.value as RangeKey;
          const next = new URLSearchParams(searchParams.toString());
          if (v && v !== "current_month") next.set("range", v);
          else next.delete("range");
          const qs = next.toString();
          router.push(qs ? `${basePath}?${qs}` : basePath);
        }}
        className="rounded border border-border bg-transparent px-2 py-1 text-xs"
      >
        {RANGE_OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}
