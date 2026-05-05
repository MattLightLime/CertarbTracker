import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { syncGotoCallReports } from "@/lib/goto/sync-reports";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /api/sync/goto?days=N
 *
 * Account-wide GoTo sync via Call Events Report API. With ?days=N (1-30),
 * pulls the last N days of summaries — useful for one-time backfills.
 * Without ?days, uses the normal incremental cursor (last successful
 * sync time, capped at 7 days).
 */
export async function POST(req: Request) {
  const auth = createSupabaseServer();
  const {
    data: { user },
  } = await auth.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const url = new URL(req.url);
  const daysParam = url.searchParams.get("days");
  const backfillDays = daysParam
    ? Math.min(30, Math.max(1, Number.parseInt(daysParam, 10) || 0))
    : undefined;

  const admin = createSupabaseAdmin();
  const result = await syncGotoCallReports(admin, { backfillDays });
  return NextResponse.json(result, { status: result.ok ? 200 : 500 });
}
