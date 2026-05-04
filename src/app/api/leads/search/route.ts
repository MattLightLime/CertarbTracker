import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { normalizePhone } from "@/lib/utils/phone";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/leads/search?q=... — quick search across phone / name / email.
 * Returns the top 20 hits.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const q = url.searchParams.get("q")?.trim();
  if (!q) return NextResponse.json({ data: [] });

  const supabase = createSupabaseServer();

  const phone = normalizePhone(q);
  if (phone) {
    const { data } = await supabase
      .from("leads")
      .select("id, first_name, last_name, phone_normalized, email, market, lead_date, status")
      .eq("phone_normalized", phone)
      .order("lead_date", { ascending: false })
      .limit(20);
    return NextResponse.json({ data: data ?? [] });
  }

  const term = `%${q}%`;
  const { data } = await supabase
    .from("leads")
    .select("id, first_name, last_name, phone_normalized, email, market, lead_date, status")
    .or(`first_name.ilike.${term},last_name.ilike.${term},email.ilike.${term}`)
    .order("lead_date", { ascending: false })
    .limit(20);
  return NextResponse.json({ data: data ?? [] });
}
