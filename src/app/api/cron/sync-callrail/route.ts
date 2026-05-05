import { NextResponse } from "next/server";
import { cronAuthorized } from "@/lib/auth/cron";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { syncCallRailCalls } from "@/lib/callrail/sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * GET /api/cron/sync-callrail
 *
 * Pulls calls from every configured CallRail account. Idempotent on
 * call.id. Runs hourly via vercel.json.
 */
export async function GET(req: Request) {
  if (!cronAuthorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const supabase = createSupabaseAdmin();
  const result = await syncCallRailCalls(supabase);
  return NextResponse.json(result, { status: result.ok ? 200 : 500 });
}
