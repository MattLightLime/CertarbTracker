import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { syncGotoMessages } from "@/lib/goto/sync-messages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /api/sync/goto-sms?days=N
 *
 * Account-wide GoTo SMS/MMS sync via the message-reports BFF. Mirrors
 * /api/sync/goto. With ?days=N (1-30), backfills the last N days. Without,
 * uses the incremental cursor from data_sync_log
 * (sync_type='goto_messages_pull'), capped at 30 days.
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
  const result = await syncGotoMessages(admin, { backfillDays });
  return NextResponse.json(result, { status: result.ok ? 200 : 500 });
}
