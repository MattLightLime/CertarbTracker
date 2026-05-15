"use client";

import { useRouter, useSearchParams } from "next/navigation";

interface Option {
  slug: string;
  display_name: string;
}

interface Props {
  options: Option[];
  /** Current `?source=` slug, or null for "All". */
  current: string | null;
  /** Path to push to (`?source=` will be appended/cleared; other params preserved). */
  basePath: string;
}

/**
 * Source dropdown. Auto-submits on change by pushing a new URL so the filter
 * is bookmarkable. Preserves any other query params (e.g. ?range=) by reading
 * the live searchParams and mutating only the `source` key.
 */
export function SourceFilter({ options, current, basePath }: Props) {
  const router = useRouter();
  const searchParams = useSearchParams();
  return (
    <label className="flex items-center gap-2 text-xs text-muted-foreground">
      <span>Filter by source</span>
      <select
        value={current ?? ""}
        onChange={(e) => {
          const v = e.target.value;
          const next = new URLSearchParams(searchParams.toString());
          if (v) next.set("source", v);
          else next.delete("source");
          const qs = next.toString();
          router.push(qs ? `${basePath}?${qs}` : basePath);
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
