import { NextResponse } from "next/server";
import { z } from "zod";
import { createSupabaseServer } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const supabase = createSupabaseServer();
  const { data, error } = await supabase
    .from("lead_sources")
    .select("*")
    .order("display_name");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ data: data ?? [] });
}

const UpsertSchema = z.object({
  slug: z.string().min(1),
  display_name: z.string().min(1),
  source_type: z.string().min(1),
  tracking_method: z.string().min(1),
  callrail_number: z.string().nullish(),
  goto_number: z.string().nullish(),
  goto_label: z.string().nullish(),
  market: z.enum(["nashville", "greensboro", "atlanta"]).nullish(),
  is_active: z.boolean().default(true),
  notes: z.string().nullish(),
});

export async function POST(req: Request) {
  const supabase = createSupabaseServer();
  const body = await req.json().catch(() => null);
  const parsed = UpsertSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid body", issues: parsed.error.issues }, { status: 400 });
  }

  const { error } = await supabase
    .from("lead_sources")
    .upsert(parsed.data, { onConflict: "slug" });
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
