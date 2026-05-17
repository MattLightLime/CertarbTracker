"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  SITE_LEAD_STATUSES,
  STATUS_LABELS,
  STATUS_BADGE,
  type SiteLeadStatus,
} from "@/lib/site-leads/display";

interface Props {
  id: string;
  status: string;
  isArchived: boolean;
}

/**
 * Status workflow + archive controls for the site lead detail page. PATCHes
 * /api/site-leads/[id] and triggers a router refresh on success so the
 * status badge + activity timeline reflect the change. Each status button is
 * highlighted when current and disabled while a request is in flight.
 */
export function SiteLeadActions({ id, status, isArchived }: Props) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [optimistic, setOptimistic] = useState<{
    status?: string;
    isArchived?: boolean;
  }>({});

  const currentStatus = optimistic.status ?? status;
  const currentArchived = optimistic.isArchived ?? isArchived;

  async function patch(body: { lead_status?: SiteLeadStatus; is_archived?: boolean }) {
    setError(null);
    setOptimistic({
      status: body.lead_status ?? optimistic.status,
      isArchived: body.is_archived ?? optimistic.isArchived,
    });
    const res = await fetch(`/api/site-leads/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      setError(data?.error ?? `Update failed (${res.status})`);
      setOptimistic({}); // roll back
      return;
    }
    startTransition(() => router.refresh());
  }

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap gap-1">
        {SITE_LEAD_STATUSES.map((s) => {
          const active = currentStatus === s;
          return (
            <button
              key={s}
              type="button"
              disabled={pending || active}
              onClick={() => patch({ lead_status: s })}
              className={
                active
                  ? `rounded-md px-3 py-1 text-xs font-medium ${STATUS_BADGE[s] ?? "bg-muted"}`
                  : "rounded-md border border-border px-3 py-1 text-xs hover:bg-muted disabled:opacity-50"
              }
            >
              {STATUS_LABELS[s] ?? s}
            </button>
          );
        })}
      </div>
      <div className="flex items-center gap-2 text-xs">
        <button
          type="button"
          disabled={pending}
          onClick={() => patch({ is_archived: !currentArchived })}
          className="rounded-md border border-border px-3 py-1 hover:bg-muted disabled:opacity-50"
        >
          {currentArchived ? "Unarchive" : "Archive"}
        </button>
        {error && <span className="text-red-600">{error}</span>}
      </div>
    </div>
  );
}
