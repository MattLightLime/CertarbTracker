"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

interface ImportResult {
  ok?: boolean;
  processed?: number;
  call_records_upserted?: number;
  leads_upserted?: number;
  skipped?: number;
  errored?: number;
  error?: string;
  sample_skipped?: { row: number; reason: string }[];
  headers_detected?: string[];
}

export function GotoCsvUploadForm() {
  const router = useRouter();
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!file) return;
    setBusy(true);
    setResult(null);

    const fd = new FormData();
    fd.append("file", file);
    const res = await fetch("/api/import/goto-csv", { method: "POST", body: fd });
    const data: ImportResult = await res.json();
    setResult(data);
    setBusy(false);
    if (data.ok) router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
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
            <>
              Processed {result.processed} rows · upserted{" "}
              {result.call_records_upserted ?? 0} call records,{" "}
              {result.leads_upserted ?? 0} leads
              {result.skipped ? ` · skipped ${result.skipped}` : ""}
              {result.errored ? ` · errored ${result.errored}` : ""}
            </>
          ) : (
            <>Failed: {result.error}</>
          )}
          {result.sample_skipped && result.sample_skipped.length > 0 && (
            <ul className="mt-2 list-disc pl-5 text-xs text-muted-foreground">
              {result.sample_skipped.slice(0, 5).map((s, i) => (
                <li key={i}>
                  Row {s.row}: {s.reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </form>
  );
}
