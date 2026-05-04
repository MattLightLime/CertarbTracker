"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export function RunMatchingButton() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setLast(null);
    const res = await fetch("/api/matching/run", { method: "POST" });
    const data = await res.json();
    if (data.ok) {
      setLast(
        `${data.auto_matches} auto · ${data.review_low_confidence} low-conf · ${data.review_no_match} no-match`,
      );
      router.refresh();
    } else {
      setLast(data.error || "failed");
    }
    setBusy(false);
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        onClick={run}
        disabled={busy}
        className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
      >
        {busy ? "Running…" : "Run matching"}
      </button>
      {last && <span className="text-xs text-muted-foreground">{last}</span>}
    </div>
  );
}
