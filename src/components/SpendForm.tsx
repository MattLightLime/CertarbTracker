"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

interface Source {
  slug: string;
  display_name: string;
}

export function SpendForm({ sources }: { sources: Source[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);

    const fd = new FormData(e.currentTarget);
    const payload = {
      source_slug: fd.get("source_slug"),
      period_start: fd.get("period_start"),
      period_end: fd.get("period_end"),
      period_type: fd.get("period_type") || "monthly",
      spend_amount: Number(fd.get("spend_amount")),
      impressions: fd.get("impressions") ? Number(fd.get("impressions")) : null,
      clicks: fd.get("clicks") ? Number(fd.get("clicks")) : null,
      notes: fd.get("notes") || null,
      data_source: "manual_entry",
    };
    const res = await fetch("/api/spend", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!data.ok) {
      setError(data.error ?? "failed");
      setBusy(false);
      return;
    }
    (e.target as HTMLFormElement).reset();
    setBusy(false);
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="grid gap-3 md:grid-cols-3">
      <Field label="Source">
        <select name="source_slug" required className="w-full rounded-md border border-border bg-transparent px-2 py-1.5 text-sm">
          <option value="">— pick a source —</option>
          {sources.map((s) => (
            <option key={s.slug} value={s.slug}>{s.display_name}</option>
          ))}
        </select>
      </Field>
      <Field label="Period start">
        <input type="date" name="period_start" required className="w-full rounded-md border border-border bg-transparent px-2 py-1.5 text-sm" />
      </Field>
      <Field label="Period end">
        <input type="date" name="period_end" required className="w-full rounded-md border border-border bg-transparent px-2 py-1.5 text-sm" />
      </Field>
      <Field label="Period type">
        <select name="period_type" defaultValue="monthly" className="w-full rounded-md border border-border bg-transparent px-2 py-1.5 text-sm">
          <option>daily</option>
          <option>weekly</option>
          <option>monthly</option>
          <option>quarterly</option>
          <option>yearly</option>
        </select>
      </Field>
      <Field label="Spend ($)">
        <input type="number" step="0.01" name="spend_amount" required className="w-full rounded-md border border-border bg-transparent px-2 py-1.5 text-sm" />
      </Field>
      <Field label="Impressions (optional)">
        <input type="number" name="impressions" className="w-full rounded-md border border-border bg-transparent px-2 py-1.5 text-sm" />
      </Field>
      <Field label="Clicks (optional)">
        <input type="number" name="clicks" className="w-full rounded-md border border-border bg-transparent px-2 py-1.5 text-sm" />
      </Field>
      <Field label="Notes (optional)">
        <input type="text" name="notes" className="w-full rounded-md border border-border bg-transparent px-2 py-1.5 text-sm" />
      </Field>
      <div className="flex items-end">
        <button
          type="submit"
          disabled={busy}
          className="w-full rounded-md bg-accent px-3 py-2 text-sm font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
        >
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
      {error && <p className="md:col-span-3 text-xs text-red-500">{error}</p>}
    </form>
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
