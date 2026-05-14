import Link from "next/link";
import { createSupabaseServer } from "@/lib/supabase/server";
import { formatPhone } from "@/lib/utils/phone";
import { formatDate } from "@/lib/utils/datetime";
import { RunMatchingButton } from "@/components/RunMatchingButton";
import { AttributionChart } from "@/components/AttributionChart";

export const dynamic = "force-dynamic";

interface SearchParams {
  attribution?: "matched" | "review" | "unmatched";
  q?: string;
}

export default async function AttributionPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const supabase = createSupabaseServer();

  const { data: summary } = await supabase
    .from("v_attribution_summary")
    .select("source_name, won_jobs, won_revenue");

  const { data: quotes } = await supabase
    .from("jobber_quotes")
    .select(
      "id, quote_number, client_name, client_phone_normalized, total, status, lead_source_raw, drafted_date, lead_quote_matches(id, status, match_method, match_confidence, lead_id, leads:lead_id(first_name, last_name, lead_sources:lead_source_id(slug, display_name))), manual_review_queue(id, reason, status)",
    )
    .order("drafted_date", { ascending: false, nullsFirst: false })
    .limit(200);

  const filtered = (quotes ?? []).filter((row) => {
    const matches = (row as unknown as { lead_quote_matches?: { status: string }[] }).lead_quote_matches ?? [];
    const reviews = (row as unknown as { manual_review_queue?: { status: string }[] }).manual_review_queue ?? [];
    const hasMatch = matches.some((m) => m.status !== "rejected");
    const hasReview = reviews.some((r) => r.status === "pending");
    if (searchParams.attribution === "matched") return hasMatch;
    if (searchParams.attribution === "review") return hasReview && !hasMatch;
    if (searchParams.attribution === "unmatched") return !hasMatch && !hasReview;
    return true;
  });

  return (
    <div className="space-y-4">
      <header className="flex items-end justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Jobber Attribution</h1>
          <p className="text-sm text-muted-foreground">
            Each Jobber quote with the lead source we attributed it to.
          </p>
        </div>
        <RunMatchingButton />
      </header>

      <AttributionChart data={summary ?? []} />

      <div className="flex gap-2 text-sm">
        {[
          { k: "all", label: "All" },
          { k: "matched", label: "Matched" },
          { k: "review", label: "Needs review" },
          { k: "unmatched", label: "Unmatched" },
        ].map((tab) => {
          const active = (searchParams.attribution ?? "all") === tab.k;
          const href = tab.k === "all" ? "/dashboard/attribution" : `/dashboard/attribution?attribution=${tab.k}`;
          return (
            <Link
              key={tab.k}
              href={href}
              className={
                active
                  ? "rounded-md bg-accent px-3 py-1 text-accent-foreground"
                  : "rounded-md border border-border px-3 py-1 hover:bg-muted"
              }
            >
              {tab.label}
            </Link>
          );
        })}
      </div>

      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="min-w-full text-sm">
          <thead className="bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="px-3 py-2">Quote #</th>
              <th className="px-3 py-2">Client</th>
              <th className="px-3 py-2">Phone</th>
              <th className="px-3 py-2 text-right">Total</th>
              <th className="px-3 py-2">Quote status</th>
              <th className="px-3 py-2">Attributed source</th>
              <th className="px-3 py-2">Method · Confidence</th>
              <th className="px-3 py-2">Drafted</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((q) => {
              const matches = (q as unknown as { lead_quote_matches?: { status: string; match_method: string; match_confidence: number; leads: { first_name: string | null; last_name: string | null; lead_sources?: { display_name: string } | null } | null }[] }).lead_quote_matches ?? [];
              const reviews = (q as unknown as { manual_review_queue?: { status: string }[] }).manual_review_queue ?? [];
              const activeMatch = matches.find((m) => m.status !== "rejected");
              const review = reviews.find((r) => r.status === "pending");

              const sourceLabel = activeMatch?.leads?.lead_sources?.display_name ?? null;
              const tone = activeMatch ? "match" : review ? "review" : "none";
              return (
                <tr key={q.id} className="border-t border-border">
                  <td className="px-3 py-2">
                    <span className="font-mono text-xs">{q.quote_number}</span>
                  </td>
                  <td className="px-3 py-2">{q.client_name ?? "—"}</td>
                  <td className="px-3 py-2 text-xs">{formatPhone(q.client_phone_normalized)}</td>
                  <td className="px-3 py-2 text-right">
                    {q.total != null ? `$${Number(q.total).toLocaleString()}` : "—"}
                  </td>
                  <td className="px-3 py-2 text-xs">{q.status}</td>
                  <td className="px-3 py-2">
                    <span className={badge(tone)}>
                      {sourceLabel ?? (review ? "needs review" : "unmatched")}
                    </span>
                    {q.lead_source_raw && !sourceLabel && (
                      <div className="mt-0.5 text-[10px] text-muted-foreground">
                        Jobber tag: {q.lead_source_raw}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2 text-xs text-muted-foreground">
                    {activeMatch
                      ? `${activeMatch.match_method} · ${(Number(activeMatch.match_confidence) * 100).toFixed(0)}%`
                      : "—"}
                  </td>
                  <td className="px-3 py-2 text-xs text-muted-foreground">
                    {q.drafted_date ? formatDate(q.drafted_date) : "—"}
                  </td>
                </tr>
              );
            })}
            {filtered.length === 0 && (
              <tr>
                <td colSpan={8} className="px-3 py-12 text-center text-muted-foreground">
                  No quotes for this filter. Upload a Jobber CSV under <strong>Import / Sync</strong>.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function badge(tone: "match" | "review" | "none"): string {
  if (tone === "match") {
    return "rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs text-emerald-600";
  }
  if (tone === "review") {
    return "rounded-full bg-amber-500/15 px-2 py-0.5 text-xs text-amber-600";
  }
  return "rounded-full bg-red-500/15 px-2 py-0.5 text-xs text-red-600";
}
