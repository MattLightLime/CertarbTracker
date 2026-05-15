import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { syncCallRailTexts } from "@/lib/callrail/sync-texts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /api/sync/callrail-texts?days=N
 *
 * Account-wide CallRail SMS/MMS sync via /v3/a/{account_id}/text-messages.json.
 * With ?days=N (1-90), backfills the last N days. Without, uses the
 * incremental cursor from data_sync_log (sync_type='callrail_texts_pull'),
 * capped at 90 days.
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
  const result = await syncCallRailTexts(admin, { backfillDays });
  return NextResponse.json(result, { status: result.ok ? 200 : 500 });
}
