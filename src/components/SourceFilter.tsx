"use client";

import { useRouter } from "next/navigation";

interface Option {
  slug: string;
  display_name: string;
}

interface Props {
  options: Option[];
  /** Current `?source=` slug, or null for "All". */
  current: string | null;
  /** Path to push to (`?source=` will be appended/cleared). */
  basePath: string;
}

/**
 * Server-component-friendly source dropdown. Auto-submits on change by
 * pushing a new URL so the filter is bookmarkable. Used by the Marketing
 * Spend page's spend-vs-revenue chart.
 */
export function SourceFilter({ options, current, basePath }: Props) {
  const router = useRouter();
  return (
    <label className="flex items-center gap-2 text-xs text-muted-foreground">
      <span>Filter by source</span>
      <select
        value={current ?? ""}
        onChange={(e) => {
          const v = e.target.value;
          router.push(v ? `${basePath}?source=${encodeURIComponent(v)}` : basePath);
        }}
        className="rounded border border-border bg-transparent px-2 py-1 text-xs"
      >
        <option value="">All sources</option>
        {options.map((o) => (
          <option key={o.slug} value={o.slug}>
            {o.display_name}
          </option>
        ))}
      </select>
    </label>
  );
}
