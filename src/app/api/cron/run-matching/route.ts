import { NextResponse } from "next/server";
import { cronAuthorized } from "@/lib/auth/cron";
import { runMatching } from "@/lib/matching/run";
import { createSupabaseAdmin } from "@/lib/supabase/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/cron/run-matching
 *
 * Re-runs the attribution engine against any unmatched jobber_quotes.
 * Safe to schedule daily; also called manually after Jobber CSV upload.
 */
export async function GET(req: Request) {
  if (!cronAuthorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const supabase = createSupabaseAdmin();
  const result = await runMatching(supabase);
  return NextResponse.json({ ok: true, ...result });
}
