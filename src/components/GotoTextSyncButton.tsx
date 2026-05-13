"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

interface SyncResult {
  ok?: boolean;
  owner_phones?: number;
  known_contacts?: number;
  messages_listed?: number;
  text_messages_upserted?: number;
  leads_upserted?: number;
  errors?: number;
  endpoint_used?: string;
  message?: string;
}

export function GotoTextSyncButton() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SyncResult | null>(null);
  const [days, setDays] = useState<number>(0);

  async function run() {
    setBusy(true);
    setResult(null);
    const url = days > 0 ? `/api/sync/goto-sms?days=${days}` : "/api/sync/goto-sms";
    const res = await fetch(url, { method: "POST" });
    const data: SyncResult = await res.json();
    setResult(data);
    setBusy(false);
    // Only auto-refresh the page (which updates the Recent sync activity
    // table) when we actually wrote rows — otherwise the refresh wipes the
    // diagnostic message before it can be read.
    if (data.ok && (data.text_messages_upserted ?? 0) > 0) {
      setTimeout(() => router.refresh(), 4000);
    }
  }

  async function copyMessage() {
    if (!result?.message) return;
    try {
      await navigator.clipboard.writeText(result.message);
    } catch {
      // Ignore — user can still select + copy manually.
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
            ? "Syncing GoTo texts…"
            : days > 0
              ? `Sync last ${days} days`
              : "Sync GoTo texts now"}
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
                Queried <strong>{result.owner_phones ?? 0}</strong> owner number
                {result.owner_phones === 1 ? "" : "s"} ×{" "}
                <strong>{result.known_contacts ?? 0}</strong> known contact
                {result.known_contacts === 1 ? "" : "s"} · listed{" "}
                {result.messages_listed ?? 0} messages · upserted{" "}
                {result.text_messages_upserted ?? 0} texts,{" "}
                {result.leads_upserted ?? 0} leads
                {result.errors ? ` · ${result.errors} errors` : ""}
              </div>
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
