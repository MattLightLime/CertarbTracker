"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { formatPhone } from "@/lib/utils/phone";
import { formatDate, formatTime, formatDateTime } from "@/lib/utils/datetime";

export interface MissedCall {
  id: string;
  call_date: string;
  caller_phone_normalized: string | null;
  caller_phone_raw: string | null;
  caller_name: string | null;
  caller_city: string | null;
  caller_state: string | null;
  tracking_number: string | null;
  called_number_label: string | null;
  source_display_name: string | null;
  is_first_time_caller: boolean | null;
  handled: boolean;
  handled_at: string | null;
  handled_by_email: string | null;
  handled_note: string | null;
}

export function MissedCallRow({ call }: { call: MissedCall }) {
  const router = useRouter();
  const [note, setNote] = useState(call.handled_note ?? "");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  async function patch(handled: boolean) {
    setError(null);
    const res = await fetch(`/api/calls/${call.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ handled, note: handled ? note.trim() || null : null }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      setError(data.error ?? "failed");
      return;
    }
    startTransition(() => router.refresh());
  }

  const callerName = call.caller_name?.trim() || "Unknown caller";
  const location = [call.caller_city, call.caller_state].filter(Boolean).join(", ");
  const phoneDisplay = formatPhone(call.caller_phone_normalized) || call.caller_phone_raw || "—";
  const trackingDisplay = formatPhone(call.tracking_number);

  return (
    <div
      className={
        call.handled
          ? "rounded-lg border border-border bg-muted/30 p-4"
          : "rounded-lg border border-border p-4"
      }
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-sm font-medium">{callerName}</span>
        <span className="font-mono text-xs">{phoneDisplay}</span>
        {location && <span className="text-xs text-muted-foreground">{location}</span>}
        {call.is_first_time_caller === true && (
          <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] text-emerald-600">
            new caller
          </span>
        )}
        <span className="ml-auto text-xs text-muted-foreground">
          {formatDate(call.call_date)} · {formatTime(call.call_date)}
        </span>
      </div>

      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {call.source_display_name && <span>{call.source_display_name}</span>}
        {call.called_number_label && <span>{call.called_number_label}</span>}
        {trackingDisplay && <span className="font-mono">{trackingDisplay}</span>}
      </div>

      {call.handled ? (
        <div className="mt-3 rounded-md bg-emerald-500/10 p-3 text-xs">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="font-medium text-emerald-700">Handled</span>
            <span className="text-muted-foreground">
              by {call.handled_by_email ?? "unknown"} on{" "}
              {call.handled_at ? formatDateTime(call.handled_at) : "—"}
            </span>
          </div>
          {call.handled_note && (
            <p className="mt-1 whitespace-pre-wrap text-foreground">{call.handled_note}</p>
          )}
          <button
            type="button"
            disabled={pending}
            onClick={() => patch(false)}
            className="mt-2 text-xs text-muted-foreground underline hover:text-foreground disabled:opacity-50"
          >
            Reopen
          </button>
        </div>
      ) : (
        <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-start">
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Note (optional) — e.g. left voicemail, scheduled callback Tue"
            rows={2}
            className="flex-1 rounded-md border border-border bg-transparent px-2 py-1.5 text-sm"
          />
          <button
            type="button"
            disabled={pending}
            onClick={() => patch(true)}
            className="rounded-md bg-accent px-3 py-2 text-sm text-accent-foreground hover:opacity-90 disabled:opacity-50"
          >
            Mark handled
          </button>
        </div>
      )}

      {error && <p className="mt-2 text-xs text-red-500">{error}</p>}
    </div>
  );
}
