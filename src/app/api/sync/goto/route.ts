import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { syncGotoCallReports } from "@/lib/goto/sync-reports";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /api/sync/goto — manually trigger an account-wide GoTo sync.
 * Authenticated users only. Uses the Call Events Report API which
 * captures queue, AI receptionist, and missed calls — the per-user
 * call-history endpoint missed those.
 */
export async function POST() {
  const auth = createSupabaseServer();
  const {
    data: { user },
  } = await auth.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const admin = createSupabaseAdmin();
  const result = await syncGotoCallReports(admin);
  return NextResponse.json(result, { status: result.ok ? 200 : 500 });
}
