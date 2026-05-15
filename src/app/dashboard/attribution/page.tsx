import Link from "next/link";
import { createSupabaseServer } from "@/lib/supabase/server";
import { formatPhone } from "@/lib/utils/phone";
import { formatDate } from "@/lib/utils/datetime";
import { jobberRawSourceToSlug } from "@/lib/utils/jobber-source-map";
import { RunMatchingButton } from "@/components/RunMatchingButton";
import { AttributionChart, type AttributionChartDatum } from "@/components/AttributionChart";

export const dynamic = "force-dynamic";

// Confidence we assign to a quote attributed purely off Jobber's own
// lead_source tag (no lead match). Display-only — not persisted.
const JOBBER_TAG_CONFIDENCE = 0.55;

type SourceKind = "match" | "tag" | "none";

/**
 * Display-level merges: sources that are the same business but appear under
 * multiple names (in our lead_sources table OR as Jobber tags) get unified
 * to a single canonical label so the attribution chart shows one bar.
 */
const SOURCE_ALIASES: Array<{ match: RegExp; canonical: string }> = [
  // HomePros Magazine == Money Savers — same business, two names.
  { match: /money\s*saver|home\s*pros/i, canonical: "HomePros Magazine" },
];

function canonicalizeSourceName(name: string): string {
  for (const a of SOURCE_ALIASES) {
    if (a.match.test(name)) return a.canonical;
  }
  return name;
}

/**
 * Resolve a quote's attribution source for display.
 *   1. A real lead-quote match wins — that's the strongest signal.
 *   2. Else fall back to Jobber's own lead_source tag: a recognized channel
 *      (Google, Facebook, magazines, …) attributes to that source; a
 *      "referral" tag gets its own "Referrals" bucket.
 *   3. Everything else — unrecognized tag, blank tag, matched-but-sourceless
 *      lead — rolls into "Other".
 * The final name passes through canonicalizeSourceName so display aliases
 * (HomePros == Money Savers) collapse to one bar.
 */
function resolveSource(
  leadSourceRaw: string | null | undefined,
  matchedSourceName: string | null | undefined,
  slugToDisplay: Map<string, string>,
): { name: string; kind: SourceKind } {
  if (matchedSourceName) {
    return { name: canonicalizeSourceName(matchedSourceName), kind: "match" };
  }
  const slug = jobberRawSourceToSlug(leadSourceRaw);
  if (slug === "referral") return { name: "Referrals", kind: "tag" };
  if (slug && slugToDisplay.has(slug)) {
    return { name: canonicalizeSourceName(slugToDisplay.get(slug) ?? "Other"), kind: "tag" };
  }
  // Last-ditch: the raw Jobber tag itself might be an aliased name even if
  // jobberRawSourceToSlug didn't recognize it (e.g. "Money Savers" with no
  // regex rule). Check it directly before falling to "Other".
  if (leadSourceRaw) {
    const aliased = canonicalizeSourceName(leadSourceRaw);
    if (aliased !== leadSourceRaw) return { name: aliased, kind: "tag" };
  }
  return { name: "Other", kind: "none" };
}

type RangeKey = "7d" | "30d" | "all";

interface SearchParams {
  attribution?: "matched" | "review" | "unmatched";
  range?: RangeKey;
  q?: string;
}

const RANGE_DAYS: Record<Exclude<RangeKey, "all">, number> = {
  "7d": 7,
  "30d": 30,
};

const RANGE_TABS: { k: RangeKey; label: string }[] = [
  { k: "7d", label: "Last 7 days" },
  { k: "30d", label: "Last month" },
  { k: "all", label: "All time" },
];

/** Resolve `?range=` to an ISO cutoff (null = all time). */
function resolveSince(range: RangeKey | undefined): string | null {
  if (!range || range === "all") return null;
  const days = RANGE_DAYS[range];
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

/** Build an href that keeps the other filter param intact. */
function buildHref(params: SearchParams, patch: Partial<SearchParams>): string {
  const merged = { ...params, ...patch };
  const q = new URLSearchParams();
  if (merged.attribution) q.set("attribution", merged.attribution);
  if (merged.range && merged.range !== "all") q.set("range", merged.range);
  if (merged.q) q.set("q", merged.q);
  const qs = q.toString();
  return qs ? `/dashboard/attribution?${qs}` : "/dashboard/attribution";
}

interface QuoteAggRow {
  total: number | string | null;
  status: string | null;
  lead_source_raw: string | null;
  lead_quote_matches?: {
    status: string;
    leads: { lead_sources?: { display_name: string } | null } | null;
  }[];
}

/**
 * Pull every jobber_quote in the window (paginated past the 1000-row cap) with
 * just the fields the charts need: total, status, Jobber's lead_source tag,
 * and the attributed source.
 */
async function fetchQuotesForCharts(
  supabase: ReturnType<typeof createSupabaseServer>,
  since: string | null,
): Promise<QuoteAggRow[]> {
  const all: QuoteAggRow[] = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    let q = supabase
      .from("jobber_quotes")
      .select(
        "total, status, lead_source_raw, lead_quote_matches(status, leads:lead_id(lead_sources:lead_source_id(display_name)))",
      )
      .range(from, from + PAGE - 1);
    if (since) q = q.gte("drafted_date", since);
    const { data } = await q;
    const rows = (data ?? []) as unknown as QuoteAggRow[];
    all.push(...rows);
    if (rows.length < PAGE) break;
  }
  return all;
}

/**
 * Split quotes into "won" (status Converted) and "open" (anything not
 * Converted and not Archived) buckets, summing count + dollar value per
 * attributed source. Archived/lost quotes are excluded from both. Source is
 * resolved via resolveSource — real lead match first, Jobber tag second,
 * "Other" last.
 */
function aggregateBySource(
  rows: QuoteAggRow[],
  slugToDisplay: Map<string, string>,
): {
  won: AttributionChartDatum[];
  open: AttributionChartDatum[];
} {
  const won = new Map<string, AttributionChartDatum>();
  const open = new Map<string, AttributionChartDatum>();

  const bump = (
    map: Map<string, AttributionChartDatum>,
    source: string,
    value: number,
  ) => {
    const cur = map.get(source) ?? { source, count: 0, value: 0 };
    cur.count += 1;
    cur.value += value;
    map.set(source, cur);
  };

  for (const r of rows) {
    const status = r.status ?? "";
    if (status === "Archived") continue; // lost — not in either chart

    const activeMatch = (r.lead_quote_matches ?? []).find((m) => m.status !== "rejected");
    const { name: source } = resolveSource(
      r.lead_source_raw,
      activeMatch?.leads?.lead_sources?.display_name ?? null,
      slugToDisplay,
    );
    const value = Number(r.total ?? 0);

    if (status === "Converted") bump(won, source, value);
    else bump(open, source, value);
  }

  return {
    won: [...won.values()],
    open: [...open.values()],
  };
}

export default async function AttributionPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const supabase = createSupabaseServer();
  const range: RangeKey = searchParams.range ?? "all";
  const since = resolveSince(range);

  // slug → display_name, for resolving Jobber-tag fallbacks to a real source.
  const { data: leadSources } = await supabase
    .from("lead_sources")
    .select("slug, display_name");
  const slugToDisplay = new Map<string, string>(
    (leadSources ?? []).map((s) => [s.slug as string, s.display_name as string]),
  );

  // Chart data — full paginated aggregation over the window.
  const chartRows = await fetchQuotesForCharts(supabase, since);
  const { won, open } = aggregateBySource(chartRows, slugToDisplay);

  // Table data — same window, capped at 200 for display.
  let quotesQuery = supabase
    .from("jobber_quotes")
    .select(
      "id, quote_number, client_name, client_phone_normalized, total, status, lead_source_raw, drafted_date, lead_quote_matches(id, status, match_method, match_confidence, lead_id, leads:lead_id(first_name, last_name, lead_sources:lead_source_id(slug, display_name))), manual_review_queue(id, reason, status)",
    )
    .order("drafted_date", { ascending: false, nullsFirst: false })
    .limit(200);
  if (since) quotesQuery = quotesQuery.gte("drafted_date", since);
  const { data: quotes } = await quotesQuery;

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

  const rangeLabel = RANGE_TABS.find((t) => t.k === range)?.label ?? "All time";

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

      {/* Date range filter — applies to both charts and the table. */}
      <div className="flex items-center gap-2 text-sm">
        <span className="text-xs uppercase tracking-wide text-muted-foreground">
          Date range
        </span>
        {RANGE_TABS.map((tab) => {
          const active = range === tab.k;
          return (
            <Link
              key={tab.k}
              href={buildHref(searchParams, { range: tab.k })}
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

      <div className="grid gap-4 lg:grid-cols-2">
        <AttributionChart
          data={won}
          title={`Won jobs & revenue by source — ${rangeLabel}`}
          countLabel="jobs"
          valueLabel="Revenue"
          valueColor="hsl(142.1 76.2% 36.3%)"
          emptyMessage="No won jobs in this window. Converted Jobber quotes matched to a lead show up here."
        />
        <AttributionChart
          data={open}
          title={`Open quotes & pipeline value by source — ${rangeLabel}`}
          countLabel="quotes"
          valueLabel="Quote value"
          valueColor="hsl(38 92% 50%)"
          emptyMessage="No open quotes in this window. Quotes not yet converted (and not archived) show up here."
        />
      </div>

      <div className="flex gap-2 text-sm">
        {[
          { k: "all", label: "All" },
          { k: "matched", label: "Matched" },
          { k: "review", label: "Needs review" },
          { k: "unmatched", label: "Unmatched" },
        ].map((tab) => {
          const active = (searchParams.attribution ?? "all") === tab.k;
          const href = buildHref(searchParams, {
            attribution: tab.k === "all" ? undefined : (tab.k as SearchParams["attribution"]),
          });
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

              const resolved = resolveSource(
                q.lead_source_raw,
                activeMatch?.leads?.lead_sources?.display_name ?? null,
                slugToDisplay,
              );
              // A genuinely-unknown quote ("Other") that's also in the review
              // queue still surfaces as "needs review" — that's the actionable
              // state. Tag-resolved quotes show their tag-based source.
              const tone: "match" | "tag" | "review" | "none" =
                resolved.kind === "match"
                  ? "match"
                  : resolved.kind === "tag"
                    ? "tag"
                    : review
                      ? "review"
                      : "none";
              const displayLabel = tone === "review" ? "needs review" : resolved.name;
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
                    <span className={badge(tone)}>{displayLabel}</span>
                    {q.lead_source_raw && resolved.kind !== "match" && (
                      <div className="mt-0.5 text-[10px] text-muted-foreground">
                        Jobber tag: {q.lead_source_raw}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2 text-xs text-muted-foreground">
                    {activeMatch
                      ? `${activeMatch.match_method} · ${(Number(activeMatch.match_confidence) * 100).toFixed(0)}%`
                      : resolved.kind === "tag"
                        ? `jobber_tag · ${(JOBBER_TAG_CONFIDENCE * 100).toFixed(0)}%`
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

function badge(tone: "match" | "tag" | "review" | "none"): string {
  if (tone === "match") {
    return "rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs text-emerald-600";
  }
  if (tone === "tag") {
    // Jobber-tag fallback — a softer signal than a real lead match.
    return "rounded-full bg-blue-500/15 px-2 py-0.5 text-xs text-blue-600";
  }
  if (tone === "review") {
    return "rounded-full bg-amber-500/15 px-2 py-0.5 text-xs text-amber-600";
  }
  return "rounded-full bg-red-500/15 px-2 py-0.5 text-xs text-red-600";
}
