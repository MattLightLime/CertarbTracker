import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/dashboard/roi?from=&to=
 * Joins per-source attribution + spend over the window to produce
 * cost-per-lead, cost-per-job, and ROI rows.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const to = url.searchParams.get("to") ?? new Date().toISOString().slice(0, 10);
  const from =
    url.searchParams.get("from") ??
    new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);

  const supabase = createSupabaseServer();
  const { data: sources, error: srcErr } = await supabase
    .from("lead_sources")
    .select("id, slug, display_name");
  if (srcErr) return NextResponse.json({ error: srcErr.message }, { status: 500 });

  const rows = await Promise.all(
    (sources ?? []).map(async (s) => {
      const [{ count: leads }, { data: quoteRows }, { data: spendRows }] = await Promise.all([
        supabase
          .from("leads")
          .select("id", { count: "exact", head: true })
          .eq("lead_source_id", s.id)
          .gte("lead_date", from)
          .lte("lead_date", to),
        supabase
          .from("lead_quote_matches")
          .select(
            "jobber_quotes!inner(id, status, total, drafted_date, converted_date), leads!inner(lead_source_id)",
          )
          .eq("leads.lead_source_id", s.id)
          .neq("status", "rejected")
          .gte("jobber_quotes.drafted_date", from)
          .lte("jobber_quotes.drafted_date", to),
        supabase
          .from("marketing_spend")
          .select("spend_amount, period_start, period_end")
          .eq("lead_source_id", s.id)
          .gte("period_start", from)
          .lte("period_end", to),
      ]);

      type RoiRow = {
        jobber_quotes: {
          id: string;
          status: string;
          total: number | null;
          drafted_date: string | null;
          converted_date: string | null;
        };
        leads: { lead_source_id: string | null };
      };
      const quotes = (quoteRows ?? []) as unknown as RoiRow[];
      const wonQuotes = quotes.filter((r) => r.jobber_quotes.status === "Converted");
      const wonRevenue = wonQuotes.reduce(
        (sum, r) => sum + Number(r.jobber_quotes.total ?? 0),
        0,
      );
      const spend = (spendRows ?? []).reduce((sum, r) => sum + Number(r.spend_amount ?? 0), 0);

      return {
        source_slug: s.slug,
        source_name: s.display_name,
        leads: leads ?? 0,
        quotes: quotes.length,
        won_jobs: wonQuotes.length,
        won_revenue: wonRevenue,
        spend,
        cost_per_lead: leads && leads > 0 ? spend / leads : null,
        cost_per_job: wonQuotes.length > 0 ? spend / wonQuotes.length : null,
        roi: spend > 0 ? (wonRevenue - spend) / spend : null,
      };
    }),
  );

  return NextResponse.json({ data: rows, from, to });
}
