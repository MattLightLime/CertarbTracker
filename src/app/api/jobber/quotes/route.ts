import { NextResponse } from "next/server";
import { z } from "zod";
import { createSupabaseServer } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const QuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  status: z.string().optional(),
  q: z.string().optional(),
  attribution: z.enum(["matched", "review", "unmatched"]).optional(),
});

/**
 * GET /api/jobber/quotes — paginated quotes with their attribution status.
 *
 *   attribution=matched   → has a confirmed/auto match
 *   attribution=review    → has a pending manual_review_queue row
 *   attribution=unmatched → no match and no review (rare; matching not yet run)
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const params = QuerySchema.safeParse(Object.fromEntries(url.searchParams));
  if (!params.success) {
    return NextResponse.json({ error: "invalid query", issues: params.error.issues }, { status: 400 });
  }
  const supabase = createSupabaseServer();
  const { page, pageSize, status, q, attribution } = params.data;

  let query = supabase
    .from("jobber_quotes")
    .select(
      "id, quote_number, client_name, client_phone_normalized, total, status, lead_source_raw, drafted_date, sent_date, lead_quote_matches(id, status, match_method, match_confidence, lead_id, leads:lead_id(first_name, last_name, lead_sources:lead_source_id(slug, display_name))), manual_review_queue(id, reason, status)",
      { count: "exact" },
    )
    .order("drafted_date", { ascending: false, nullsFirst: false });

  if (status) query = query.eq("status", status);
  if (q) {
    const term = `%${q}%`;
    query = query.or(`client_name.ilike.${term},client_phone_normalized.ilike.${term},client_email.ilike.${term}`);
  }

  const fromIdx = (page - 1) * pageSize;
  const { data, error, count } = await query.range(fromIdx, fromIdx + pageSize - 1);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  // Filter on attribution status client-side because PostgREST can't easily
  // express "has-related-row" filters through the embedded joins above.
  let filtered = data ?? [];
  if (attribution) {
    filtered = filtered.filter((row) => {
      const matches = (row as unknown as { lead_quote_matches?: { status: string }[] }).lead_quote_matches ?? [];
      const reviews = (row as unknown as { manual_review_queue?: { status: string }[] }).manual_review_queue ?? [];
      const hasActiveMatch = matches.some((m) => m.status !== "rejected");
      const hasPendingReview = reviews.some((r) => r.status === "pending");
      if (attribution === "matched") return hasActiveMatch;
      if (attribution === "review") return hasPendingReview && !hasActiveMatch;
      return !hasActiveMatch && !hasPendingReview;
    });
  }

  return NextResponse.json({
    data: filtered,
    page,
    pageSize,
    total: attribution ? filtered.length : count ?? 0,
  });
}
