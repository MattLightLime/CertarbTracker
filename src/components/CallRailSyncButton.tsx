"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

interface SyncResult {
  ok?: boolean;
  accounts_processed?: number;
  calls_pulled?: number;
  call_records_upserted?: number;
  leads_upserted?: number;
  errors?: number;
  per_account?: Array<{ name: string; calls: number; error?: string }>;
  message?: string;
}

export function CallRailSyncButton() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SyncResult | null>(null);
  const [days, setDays] = useState<number>(0);

  async function run() {
    setBusy(true);
    setResult(null);
    const url = days > 0 ? `/api/sync/callrail?days=${days}` : "/api/sync/callrail";
    const res = await fetch(url, { method: "POST" });
    const data: SyncResult = await res.json();
    setResult(data);
    setBusy(false);
    // Defer router.refresh() so the result panel stays visible long enough
    // to read. Navigation reset was wiping it instantly.
    if (data.ok) {
      setTimeout(() => router.refresh(), 4000);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={run}
          disabled={busy}
          className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
        >
          {busy
            ? "Syncing CallRail…"
            : days > 0
              ? `Sync last ${days} days`
              : "Sync CallRail calls now"}
        </button>
        <label className="flex items-center gap-1 text-xs text-muted-foreground">
          <span>Range:</span>
          <select
            value={days}
            onChange={(e) => setDays(Number.parseInt(e.target.value, 10))}
            disabled={busy}
            className="rounded border border-border bg-transparent px-1 py-0.5 text-xs"
          >
            <option value={0}>incremental</option>
            <option value={1}>1 day</option>
            <option value={7}>7 days</option>
            <option value={30}>30 days</option>
            <option value={90}>90 days</option>
          </select>
        </label>
      </div>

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
              <div>
                Pulled <strong>{result.calls_pulled ?? 0}</strong> calls across{" "}
                {result.accounts_processed ?? 0} account
                {(result.accounts_processed ?? 0) === 1 ? "" : "s"} · upserted{" "}
                {result.call_records_upserted ?? 0} call records,{" "}
                {result.leads_upserted ?? 0} leads
                {result.errors ? ` · ${result.errors} errors` : ""}
              </div>
              {result.per_account && result.per_account.length > 0 && (
                <ul className="mt-1 space-y-0.5 pl-4 text-[11px] text-muted-foreground">
                  {result.per_account.map((a) => (
                    <li key={a.name}>
                      <strong>{a.name}</strong>: {a.calls} calls
                      {a.error ? ` — ${a.error}` : ""}
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <>Failed: {result.message ?? "unknown error"}</>
          )}
        </div>
      )}
    </div>
  );
}
