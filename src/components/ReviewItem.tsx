"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { formatPhone } from "@/lib/utils/phone";
import { formatDate } from "@/lib/utils/datetime";

interface Source {
  slug: string;
  display_name: string;
}

interface SuggestedLead {
  id: string;
  first_name: string | null;
  last_name: string | null;
  phone_normalized: string | null;
  email: string | null;
}

interface Item {
  id: string;
  reason: string;
  jobber_quotes: {
    quote_number: number;
    client_name: string | null;
    client_phone_normalized: string | null;
    client_email: string | null;
    total: number | null;
    status: string;
    lead_source_raw: string | null;
    drafted_date: string | null;
  } | null;
  suggested_source: { slug: string; display_name: string } | null;
  suggested_lead: SuggestedLead | null;
  candidate_leads: unknown;
}

export function ReviewItem({ item, sources }: { item: Item; sources: Source[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sourceSlug, setSourceSlug] = useState(item.suggested_source?.slug ?? "");
  const [leadId, setLeadId] = useState<string | null>(item.suggested_lead?.id ?? null);

  async function resolve(resolution: "matched_to_lead" | "assigned_source_only" | "skipped") {
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/review/${item.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        resolution,
        resolved_lead_id: resolution === "matched_to_lead" ? leadId : null,
        resolved_source_slug: sourceSlug || null,
      }),
    });
    const data = await res.json();
    if (!data.ok) {
      setError(data.error ?? "failed");
      setBusy(false);
      return;
    }
    router.refresh();
  }

  const quote = item.jobber_quotes;

  return (
    <div className="rounded-lg border border-border p-4">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-mono text-sm">Q{quote?.quote_number ?? "?"}</span>
        <span className="text-sm font-medium">{quote?.client_name ?? "—"}</span>
        <span className="text-xs text-muted-foreground">
          {formatPhone(quote?.client_phone_normalized ?? null)} · {quote?.client_email ?? "—"}
        </span>
        <span className="text-xs text-muted-foreground">
          {quote?.drafted_date ? formatDate(quote.drafted_date) : "—"}
        </span>
        <span className="ml-auto rounded-full bg-amber-500/15 px-2 py-0.5 text-xs text-amber-600">
          {item.reason.replace(/_/g, " ")}
        </span>
      </div>

      <div className="mt-3 grid gap-3 md:grid-cols-2">
        <div className="space-y-2">
          <label className="block text-xs text-muted-foreground">Suggested lead</label>
          {item.suggested_lead ? (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                checked={leadId === item.suggested_lead.id}
                onChange={() => setLeadId(item.suggested_lead?.id ?? null)}
              />
              {[item.suggested_lead.first_name, item.suggested_lead.last_name].filter(Boolean).join(" ") || "—"} ·
              {" "}
              {formatPhone(item.suggested_lead.phone_normalized)}
            </label>
          ) : (
            <p className="text-xs text-muted-foreground">No matching lead found.</p>
          )}
        </div>

        <div className="space-y-2">
          <label className="block text-xs text-muted-foreground">Source attribution</label>
          <select
            value={sourceSlug}
            onChange={(e) => setSourceSlug(e.target.value)}
            className="w-full rounded-md border border-border bg-transparent px-2 py-1.5 text-sm"
          >
            <option value="">— pick a source —</option>
            {sources.map((s) => (
              <option key={s.slug} value={s.slug}>
                {s.display_name}
              </option>
            ))}
          </select>
          {quote?.lead_source_raw && (
            <p className="text-[10px] text-muted-foreground">
              Jobber raw tag: {quote.lead_source_raw}
            </p>
          )}
        </div>
      </div>

      {error && <p className="mt-2 text-xs text-red-500">{error}</p>}

      <div className="mt-3 flex flex-wrap gap-2 text-sm">
        <button
          type="button"
          disabled={busy || !leadId}
          onClick={() => resolve("matched_to_lead")}
          className="rounded-md bg-accent px-3 py-1 text-accent-foreground hover:opacity-90 disabled:opacity-50"
        >
          Match to lead
        </button>
        <button
          type="button"
          disabled={busy || !sourceSlug}
          onClick={() => resolve("assigned_source_only")}
          className="rounded-md border border-border px-3 py-1 hover:bg-muted disabled:opacity-50"
        >
          Just assign source
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => resolve("skipped")}
          className="rounded-md border border-border px-3 py-1 text-muted-foreground hover:bg-muted disabled:opacity-50"
        >
          Skip
        </button>
      </div>
    </div>
  );
}
