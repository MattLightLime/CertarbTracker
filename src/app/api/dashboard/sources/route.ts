import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Per-source breakdown read straight from v_attribution_summary. */
export async function GET() {
  const supabase = createSupabaseServer();
  const { data, error } = await supabase
    .from("v_attribution_summary")
    .select("*");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ data: data ?? [] });
}
