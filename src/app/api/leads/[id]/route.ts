import { NextResponse } from "next/server";
import { z } from "zod";
import { createSupabaseServer } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: { id: string } }) {
  const supabase = createSupabaseServer();
  const { data, error } = await supabase
    .from("leads")
    .select(
      "*, lead_sources:lead_source_id(slug,display_name), lead_quote_matches(*, jobber_quotes(*))",
    )
    .eq("id", params.id)
    .maybeSingle();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ data });
}

const PatchSchema = z.object({
  first_name: z.string().nullish(),
  last_name: z.string().nullish(),
  email: z.string().email().nullish(),
  market: z.enum(["nashville", "greensboro", "atlanta"]).nullish(),
  status: z.enum(["new", "contacted", "quoted", "won", "lost", "disqualified"]).optional(),
  description: z.string().nullish(),
  source_slug: z.string().nullish(),
});

export async function PATCH(req: Request, { params }: { params: { id: string } }) {
  const supabase = createSupabaseServer();
  const body = await req.json().catch(() => null);
  const parsed = PatchSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid body", issues: parsed.error.issues }, { status: 400 });
  }
  const v = parsed.data;

  const update: Record<string, unknown> = {};
  if (v.first_name !== undefined) update.first_name = v.first_name;
  if (v.last_name !== undefined) update.last_name = v.last_name;
  if (v.email !== undefined) update.email = v.email;
  if (v.market !== undefined) update.market = v.market;
  if (v.status !== undefined) update.status = v.status;
  if (v.description !== undefined) update.description = v.description;

  if (v.source_slug !== undefined) {
    if (v.source_slug === null) {
      update.lead_source_id = null;
    } else {
      const { data: src } = await supabase
        .from("lead_sources")
        .select("id")
        .eq("slug", v.source_slug)
        .maybeSingle();
      if (!src) return NextResponse.json({ error: "unknown source slug" }, { status: 400 });
      update.lead_source_id = src.id;
    }
  }

  const { error } = await supabase.from("leads").update(update).eq("id", params.id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
