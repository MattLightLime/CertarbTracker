"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

type Kind = "auto" | "quotes" | "jobs" | "invoices";

interface ImportResult {
  ok?: boolean;
  kind?: string;
  processed?: number;
  upserted?: number;
  skipped?: number;
  errored?: number;
  error?: string;
  sample_errors?: { row: number; reason: string }[];
}

export function JobberImportForm() {
  const router = useRouter();
  const [file, setFile] = useState<File | null>(null);
  const [kind, setKind] = useState<Kind>("auto");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!file) return;
    setBusy(true);
    setResult(null);

    const fd = new FormData();
    fd.append("file", file);
    if (kind !== "auto") fd.append("kind", kind);

    const res = await fetch("/api/import/jobber", { method: "POST", body: fd });
    const data: ImportResult = await res.json();
    setResult(data);
    setBusy(false);
    if (data.ok) {
      router.refresh();
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <div className="flex flex-wrap items-end gap-4">
        <label className="flex flex-col text-sm">
          <span className="mb-1 text-muted-foreground">CSV file</span>
          <input
            type="file"
            accept=".csv,text/csv"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            className="text-sm"
            required
          />
        </label>
        <label className="flex flex-col text-sm">
          <span className="mb-1 text-muted-foreground">Kind</span>
          <select
            value={kind}
            onChange={(e) => setKind(e.target.value as Kind)}
            className="rounded-md border border-border bg-transparent px-3 py-2 text-sm"
          >
            <option value="auto">Auto-detect</option>
            <option value="quotes">Quotes</option>
            <option value="jobs">Jobs</option>
            <option value="invoices">Invoices</option>
          </select>
        </label>
        <button
          type="submit"
          disabled={!file || busy}
          className="rounded-md bg-accent px-4 py-2 text-sm font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
        >
          {busy ? "Uploading…" : "Upload"}
        </button>
      </div>

      {result && (
        <div
          className={
            result.ok
              ? "rounded-md border border-emerald-500/40 bg-emerald-500/10 p-3 text-sm"
              : "rounded-md border border-red-500/40 bg-red-500/10 p-3 text-sm"
          }
        >
          {result.ok ? (
            <div>
              <strong>{result.kind}</strong> · processed {result.processed} ·
              upserted {result.upserted} · skipped {result.skipped} · errored{" "}
              {result.errored}
            </div>
          ) : (
            <div>
              <strong>Failed:</strong> {result.error}
            </div>
          )}
          {result.sample_errors && result.sample_errors.length > 0 && (
            <ul className="mt-2 list-disc pl-5 text-xs text-muted-foreground">
              {result.sample_errors.slice(0, 5).map((e, i) => (
                <li key={i}>
                  Row {e.row}: {e.reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </form>
  );
}
