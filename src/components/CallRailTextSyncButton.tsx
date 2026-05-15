"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

interface SyncResult {
  ok?: boolean;
  accounts_processed?: number;
  conversations_pulled?: number;
  messages_pulled?: number;
  text_messages_upserted?: number;
  leads_upserted?: number;
  errors?: number;
  message?: string;
  per_account?: Array<{ name: string; conversations: number; error?: string }>;
}

export function CallRailTextSyncButton() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SyncResult | null>(null);
  const [days, setDays] = useState<number>(0);

  async function run() {
    setBusy(true);
    setResult(null);
    const url = days > 0 ? `/api/sync/callrail-texts?days=${days}` : "/api/sync/callrail-texts";
    const res = await fetch(url, { method: "POST" });
    const data: SyncResult = await res.json();
    setResult(data);
    setBusy(false);
    if (data.ok && (data.text_messages_upserted ?? 0) > 0) {
      setTimeout(() => router.refresh(), 4000);
    }
  }

  async function copyMessage() {
    if (!result?.message) return;
    try {
      await navigator.clipboard.writeText(result.message);
    } catch {
      /* user can still select + copy manually */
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
            ? "Syncing CallRail texts…"
            : days > 0
              ? `Sync last ${days} days`
              : "Sync CallRail texts now"}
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
            <option value={3}>3 days</option>
            <option value={7}>7 days</option>
            <option value={14}>14 days</option>
            <option value={30}>30 days</option>
            <option value={60}>60 days</option>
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
                {result.accounts_processed ?? 0} account
                {result.accounts_processed === 1 ? "" : "s"} · pulled{" "}
                {result.conversations_pulled ?? 0} conversation
                {result.conversations_pulled === 1 ? "" : "s"} ·{" "}
                {result.messages_pulled ?? 0} message
                {result.messages_pulled === 1 ? "" : "s"} · upserted{" "}
                {result.text_messages_upserted ?? 0} texts,{" "}
                {result.leads_upserted ?? 0} leads
                {result.errors ? ` · ${result.errors} errors` : ""}
              </div>
              {result.per_account && result.per_account.some((a) => a.error) && (
                <details className="mt-1">
                  <summary className="cursor-pointer text-muted-foreground">
                    Per-account errors
                  </summary>
                  <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded border border-border bg-background/60 p-2 text-[10px]">
                    {JSON.stringify(
                      result.per_account.filter((a) => a.error),
                      null,
                      2,
                    )}
                  </pre>
                </details>
              )}
              {result.message && (
                <div className="mt-1 space-y-1">
                  <pre className="whitespace-pre-wrap break-all rounded border border-border bg-background/60 p-2 text-[11px] text-muted-foreground">
                    {result.message}
                  </pre>
                  <button
                    type="button"
                    onClick={copyMessage}
                    className="rounded border border-border px-2 py-0.5 text-[11px] hover:bg-muted"
                  >
                    Copy diagnostic
                  </button>
                </div>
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
