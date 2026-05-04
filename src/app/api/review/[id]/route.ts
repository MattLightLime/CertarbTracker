import { NextResponse } from "next/server";
import { z } from "zod";
import { createSupabaseServer } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: { id: string } }) {
  const supabase = createSupabaseServer();
  const { data, error } = await supabase
    .from("manual_review_queue")
    .select(
      "*, jobber_quotes(*), suggested_source:lead_sources!suggested_source_id(slug,display_name), suggested_lead:leads!suggested_lead_id(*)",
    )
    .eq("id", params.id)
    .maybeSingle();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ data });
}

const PatchSchema = z.object({
  resolution: z.enum(["matched_to_lead", "assigned_source_only", "skipped"]),
  resolved_lead_id: z.string().uuid().nullish(),
  resolved_source_slug: z.string().nullish(),
  notes: z.string().nullish(),
});

/**
 * Resolve a review item:
 *   - matched_to_lead: also creates a confirmed lead_quote_matches row.
 *   - assigned_source_only: just records the source on the quote (via review row).
 *   - skipped: marks the review done with no attribution.
 */
export async function PATCH(req: Request, { params }: { params: { id: string } }) {
  const supabase = createSupabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = await req.json().catch(() => null);
  const parsed = PatchSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid body", issues: parsed.error.issues }, { status: 400 });
  }
  const v = parsed.data;

  const { data: review, error: rvErr } = await supabase
    .from("manual_review_queue")
    .select("id, jobber_quote_id")
    .eq("id", params.id)
    .maybeSingle();
  if (rvErr) return NextResponse.json({ error: rvErr.message }, { status: 500 });
  if (!review) return NextResponse.json({ error: "not found" }, { status: 404 });

  let resolvedSourceId: string | null = null;
  if (v.resolved_source_slug) {
    const { data: src } = await supabase
      .from("lead_sources")
      .select("id")
      .eq("slug", v.resolved_source_slug)
      .maybeSingle();
    if (!src) return NextResponse.json({ error: "unknown source slug" }, { status: 400 });
    resolvedSourceId = src.id;
  }

  if (v.resolution === "matched_to_lead") {
    if (!v.resolved_lead_id) {
      return NextResponse.json({ error: "resolved_lead_id required" }, { status: 400 });
    }
    const { error: matchErr } = await supabase.from("lead_quote_matches").upsert(
      {
        lead_id: v.resolved_lead_id,
        jobber_quote_id: review.jobber_quote_id,
        match_method: "manual",
        match_confidence: 1.0,
        phone_match: false,
        name_match: false,
        status: "confirmed",
        reviewed_by: user.id,
        reviewed_at: new Date().toISOString(),
        notes: v.notes ?? null,
      },
      { onConflict: "lead_id,jobber_quote_id" },
    );
    if (matchErr) return NextResponse.json({ error: matchErr.message }, { status: 500 });

    if (resolvedSourceId) {
      await supabase
        .from("leads")
        .update({ lead_source_id: resolvedSourceId })
        .eq("id", v.resolved_lead_id);
    }
  }

  const { error } = await supabase
    .from("manual_review_queue")
    .update({
      status: "resolved",
      resolution: v.resolution,
      resolved_lead_id: v.resolved_lead_id ?? null,
      resolved_source_id: resolvedSourceId,
      resolved_by: user.id,
      resolved_at: new Date().toISOString(),
      notes: v.notes ?? null,
    })
    .eq("id", params.id);

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
