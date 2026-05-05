import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { syncCallRailCalls } from "@/lib/callrail/sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /api/sync/callrail?days=N
 *
 * Pulls CallRail calls across every configured account. With ?days=N
 * (1-90), pulls the last N days as a one-time backfill. Without ?days,
 * uses the incremental cursor (last successful run, capped at 90 days).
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
    ? Math.min(90, Math.max(1, Number.parseInt(daysParam, 10) || 0))
    : undefined;

  const admin = createSupabaseAdmin();
  const result = await syncCallRailCalls(admin, { backfillDays });
  return NextResponse.json(result, { status: result.ok ? 200 : 500 });
}
