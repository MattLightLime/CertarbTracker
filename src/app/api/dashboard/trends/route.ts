import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/dashboard/trends?days=30
 * Returns daily counts of leads + quotes + won jobs over the window.
 *
 * NOTE: This walks each table once and buckets in memory. Fine for ≤ 10k
 * records. For larger volumes, push the rollup down with a Postgres function.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const days = Math.min(365, Math.max(1, Number.parseInt(url.searchParams.get("days") ?? "30", 10)));
  const supabase = createSupabaseServer();

  const fromDate = new Date(Date.now() - (days - 1) * 86_400_000);
  const fromIso = fromDate.toISOString();
  const fromDateOnly = fromIso.slice(0, 10);

  const [{ data: leads }, { data: quotes }, { data: won }] = await Promise.all([
    supabase
      .from("leads")
      .select("lead_date")
      .gte("lead_date", fromIso)
      .limit(50_000),
    supabase
      .from("jobber_quotes")
      .select("drafted_date")
      .gte("drafted_date", fromDateOnly)
      .not("drafted_date", "is", null)
      .limit(50_000),
    supabase
      .from("jobber_quotes")
      .select("converted_date")
      .eq("status", "Converted")
      .gte("converted_date", fromDateOnly)
      .not("converted_date", "is", null)
      .limit(50_000),
  ]);

  const buckets: Record<string, { date: string; leads: number; quotes: number; won_jobs: number }> = {};
  for (let i = 0; i < days; i++) {
    const d = new Date(fromDate);
    d.setUTCDate(d.getUTCDate() + i);
    const key = d.toISOString().slice(0, 10);
    buckets[key] = { date: key, leads: 0, quotes: 0, won_jobs: 0 };
  }
  for (const l of leads ?? []) {
    const k = l.lead_date.slice(0, 10);
    if (buckets[k]) buckets[k].leads += 1;
  }
  for (const q of quotes ?? []) {
    const k = (q.drafted_date ?? "").slice(0, 10);
    if (buckets[k]) buckets[k].quotes += 1;
  }
  for (const j of won ?? []) {
    const k = (j.converted_date ?? "").slice(0, 10);
    if (buckets[k]) buckets[k].won_jobs += 1;
  }

  return NextResponse.json({
    data: Object.values(buckets).sort((a, b) => a.date.localeCompare(b.date)),
    days,
  });
}
