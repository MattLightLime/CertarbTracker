import { NextResponse } from "next/server";
import { cronAuthorized } from "@/lib/auth/cron";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { syncGotoCalls } from "@/lib/goto/sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Allow up to 5 minutes for the call-history pull on first runs.
export const maxDuration = 300;

/**
 * GET /api/cron/sync-goto
 *
 * Pulls call records from GoTo Connect's Call Reports v2 API since the last
 * successful sync (or 6h ago, capped at 7d), maps Participants → lead source
 * via GOTO_LABEL_TO_SOURCE, and upserts into `call_records` + `leads`.
 *
 * Idempotent on (source_system='goto', external_id=<call id>).
 *
 * Schedule: every 6 hours via vercel.json. Vercel hobby limits to once-daily;
 * Pro is required for sub-daily crons.
 */
export async function GET(req: Request) {
  if (!cronAuthorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const supabase = createSupabaseAdmin();
  const result = await syncGotoCalls(supabase);
  return NextResponse.json(result, { status: result.ok ? 200 : 500 });
}
