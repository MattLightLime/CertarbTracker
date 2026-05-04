import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/dashboard/summary?from=&to=
 * Returns the top-line KPI numbers for the current period and the prior
 * equal-length period so the UI can show deltas.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const to = url.searchParams.get("to") ?? new Date().toISOString();
  const from =
    url.searchParams.get("from") ??
    new Date(Date.now() - 30 * 86_400_000).toISOString();

  const supabase = createSupabaseServer();
  const fromDate = new Date(from);
  const toDate = new Date(to);
  const periodMs = toDate.getTime() - fromDate.getTime();
  const priorFrom = new Date(fromDate.getTime() - periodMs).toISOString();
  const priorTo = fromDate.toISOString();

  const [current, prior] = await Promise.all([
    aggregate(supabase, from, to),
    aggregate(supabase, priorFrom, priorTo),
  ]);

  return NextResponse.json({ current, prior, from, to });
}

async function aggregate(
  supabase: ReturnType<typeof createSupabaseServer>,
  from: string,
  to: string,
) {
  const { count: totalLeads } = await supabase
    .from("leads")
    .select("id", { count: "exact", head: true })
    .gte("lead_date", from)
    .lte("lead_date", to);

  const { count: totalQuotes } = await supabase
    .from("jobber_quotes")
    .select("id", { count: "exact", head: true })
    .gte("drafted_date", from.slice(0, 10))
    .lte("drafted_date", to.slice(0, 10));

  const { data: wonRows } = await supabase
    .from("jobber_quotes")
    .select("total")
    .eq("status", "Converted")
    .gte("converted_date", from.slice(0, 10))
    .lte("converted_date", to.slice(0, 10));

  const wonJobs = wonRows?.length ?? 0;
  const wonRevenue = (wonRows ?? []).reduce(
    (sum, r) => sum + Number(r.total ?? 0),
    0,
  );

  const closeRate = totalQuotes && totalQuotes > 0 ? (wonJobs / totalQuotes) * 100 : 0;

  return {
    total_leads: totalLeads ?? 0,
    total_quotes: totalQuotes ?? 0,
    won_jobs: wonJobs,
    won_revenue: wonRevenue,
    close_rate: Number(closeRate.toFixed(1)),
  };
}
