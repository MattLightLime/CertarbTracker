import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Conversion funnel: leads → quotes → won jobs. */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const to = url.searchParams.get("to") ?? new Date().toISOString();
  const from =
    url.searchParams.get("from") ??
    new Date(Date.now() - 30 * 86_400_000).toISOString();

  const supabase = createSupabaseServer();
  const [{ count: leads }, { count: quotes }, { data: won }] = await Promise.all([
    supabase
      .from("leads")
      .select("id", { count: "exact", head: true })
      .gte("lead_date", from)
      .lte("lead_date", to),
    supabase
      .from("jobber_quotes")
      .select("id", { count: "exact", head: true })
      .gte("drafted_date", from.slice(0, 10))
      .lte("drafted_date", to.slice(0, 10)),
    supabase
      .from("jobber_quotes")
      .select("id")
      .eq("status", "Converted")
      .gte("converted_date", from.slice(0, 10))
      .lte("converted_date", to.slice(0, 10)),
  ]);

  return NextResponse.json({
    stages: [
      { name: "Leads", count: leads ?? 0 },
      { name: "Quotes", count: quotes ?? 0 },
      { name: "Won Jobs", count: won?.length ?? 0 },
    ],
    from,
    to,
  });
}
