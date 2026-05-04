import { NextResponse } from "next/server";
import { z } from "zod";
import { createSupabaseServer } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const sourceSlug = url.searchParams.get("source");
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");

  const supabase = createSupabaseServer();
  let query = supabase
    .from("marketing_spend")
    .select("*, lead_sources:lead_source_id(slug, display_name)")
    .order("period_start", { ascending: false })
    .limit(500);

  if (sourceSlug) {
    const { data: src } = await supabase
      .from("lead_sources")
      .select("id")
      .eq("slug", sourceSlug)
      .maybeSingle();
    if (src) query = query.eq("lead_source_id", src.id);
  }
  if (from) query = query.gte("period_start", from);
  if (to) query = query.lte("period_end", to);

  const { data, error } = await query;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ data: data ?? [] });
}

const SpendSchema = z.object({
  source_slug: z.string().min(1),
  period_start: z.string(),
  period_end: z.string(),
  period_type: z.enum(["daily", "weekly", "monthly", "quarterly", "yearly"]).default("monthly"),
  spend_amount: z.coerce.number(),
  impressions: z.coerce.number().int().nullish(),
  clicks: z.coerce.number().int().nullish(),
  platform_conversions: z.coerce.number().int().nullish(),
  data_source: z.string().default("manual_entry"),
  notes: z.string().nullish(),
});

export async function POST(req: Request) {
  const supabase = createSupabaseServer();
  const body = await req.json().catch(() => null);
  const parsed = SpendSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid body", issues: parsed.error.issues }, { status: 400 });
  }

  const { data: src } = await supabase
    .from("lead_sources")
    .select("id")
    .eq("slug", parsed.data.source_slug)
    .maybeSingle();
  if (!src) return NextResponse.json({ error: "unknown source slug" }, { status: 400 });

  const { source_slug, ...rest } = parsed.data;
  void source_slug;
  const { error } = await supabase.from("marketing_spend").upsert(
    { ...rest, lead_source_id: src.id },
    { onConflict: "lead_source_id,period_start,period_type" },
  );
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
