"use client";

import { useRouter, useSearchParams } from "next/navigation";

interface Source {
  slug: string;
  display_name: string;
}

interface Props {
  sources: Source[];
  initial: {
    source?: string;
    status?: string;
    market?: string;
    q?: string;
    from?: string;
    to?: string;
  };
}

export function LeadsFilterBar({ sources, initial }: Props) {
  const router = useRouter();
  const params = useSearchParams();

  function setFilter(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    next.delete("page");
    router.push(`/dashboard/leads?${next.toString()}`);
  }

  return (
    <div className="flex flex-wrap items-end gap-3 rounded-lg border border-border bg-muted/20 p-3">
      <Field label="Search">
        <input
          type="search"
          defaultValue={initial.q ?? ""}
          placeholder="phone, name, email"
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              setFilter("q", (e.target as HTMLInputElement).value);
            }
          }}
          className="w-48 rounded-md border border-border bg-transparent px-2 py-1.5 text-sm"
        />
      </Field>
      <Field label="Source">
        <select
          defaultValue={initial.source ?? ""}
          onChange={(e) => setFilter("source", e.target.value)}
          className="rounded-md border border-border bg-transparent px-2 py-1.5 text-sm"
        >
          <option value="">All</option>
          {sources.map((s) => (
            <option key={s.slug} value={s.slug}>
              {s.display_name}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Status">
        <select
          defaultValue={initial.status ?? ""}
          onChange={(e) => setFilter("status", e.target.value)}
          className="rounded-md border border-border bg-transparent px-2 py-1.5 text-sm"
        >
          <option value="">All</option>
          {["new", "contacted", "quoted", "won", "lost", "disqualified"].map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Market">
        <select
          defaultValue={initial.market ?? ""}
          onChange={(e) => setFilter("market", e.target.value)}
          className="rounded-md border border-border bg-transparent px-2 py-1.5 text-sm"
        >
          <option value="">All</option>
          {["nashville", "greensboro", "atlanta"].map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
      </Field>
      <Field label="From">
        <input
          type="date"
          defaultValue={initial.from ?? ""}
          onChange={(e) => setFilter("from", e.target.value)}
          className="rounded-md border border-border bg-transparent px-2 py-1.5 text-sm"
        />
      </Field>
      <Field label="To">
        <input
          type="date"
          defaultValue={initial.to ?? ""}
          onChange={(e) => setFilter("to", e.target.value)}
          className="rounded-md border border-border bg-transparent px-2 py-1.5 text-sm"
        />
      </Field>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
      <span>{label}</span>
      {children}
    </label>
  );
}
