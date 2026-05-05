"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

interface SyncResult {
  ok?: boolean;
  // New report-API shape:
  summaries_listed?: number;
  reports_fetched?: number;
  // Legacy per-user shape (kept for backwards compat):
  calls_pulled?: number;
  call_records_upserted?: number;
  leads_upserted?: number;
  errors?: number;
  message?: string;
}

export function GotoSyncButton() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SyncResult | null>(null);

  async function run() {
    setBusy(true);
    setResult(null);
    const res = await fetch("/api/sync/goto", { method: "POST" });
    const data: SyncResult = await res.json();
    setResult(data);
    setBusy(false);
    if (data.ok) router.refresh();
  }

  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        onClick={run}
        disabled={busy}
        className="self-start rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
      >
        {busy ? "Syncing GoTo…" : "Sync GoTo calls now"}
      </button>
      {result && (
        <div
          className={
            result.ok
              ? "rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs"
              : "rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs"
          }
        >
          {result.ok ? (
            <>
              Listed <strong>{result.summaries_listed ?? result.calls_pulled ?? 0}</strong> calls
              · fetched {result.reports_fetched ?? 0} new ·
              {" "}upserted {result.call_records_upserted ?? 0} call records,
              {" "}{result.leads_upserted ?? 0} leads
              {result.errors ? ` · ${result.errors} errors` : ""}
            </>
          ) : (
            <>Failed: {result.message ?? "unknown error"}</>
          )}
        </div>
      )}
    </div>
  );
}
