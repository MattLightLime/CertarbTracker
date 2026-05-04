import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/review?status=pending|resolved|skipped
 * Returns the manual review queue with the related quote + suggested lead/source.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const status = url.searchParams.get("status") ?? "pending";
  const supabase = createSupabaseServer();

  const { data, error } = await supabase
    .from("manual_review_queue")
    .select(
      "*, jobber_quotes!inner(quote_number, client_name, client_phone_normalized, client_email, total, status, drafted_date), suggested_source:lead_sources!suggested_source_id(slug,display_name), suggested_lead:leads!suggested_lead_id(id, first_name, last_name, phone_normalized, email)",
    )
    .eq("status", status)
    .order("created_at", { ascending: false })
    .limit(200);

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ data: data ?? [] });
}
