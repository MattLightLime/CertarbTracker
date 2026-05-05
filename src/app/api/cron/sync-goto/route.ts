import { NextResponse } from "next/server";
import { cronAuthorized } from "@/lib/auth/cron";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { syncGotoCallReports } from "@/lib/goto/sync-reports";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * GET /api/cron/sync-goto
 *
 * Account-wide GoTo call sync via Call Events Report API. Captures every
 * call regardless of how it was answered (queue, AI receptionist, multi-
 * user, missed). Replaces the prior per-user iteration which only saw
 * calls that hit a specific user's extension.
 */
export async function GET(req: Request) {
  if (!cronAuthorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const supabase = createSupabaseAdmin();
  const result = await syncGotoCallReports(supabase);
  return NextResponse.json(result, { status: result.ok ? 200 : 500 });
}
