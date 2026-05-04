import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { runMatching } from "@/lib/matching/run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/matching/run — kicks off the matching engine for any quotes
 * that do not yet have a match or pending review item. Authenticated users
 * only; cron path is /api/cron/run-matching.
 */
export async function POST() {
  const auth = createSupabaseServer();
  const {
    data: { user },
  } = await auth.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // Use admin client for the work — bypasses RLS so we can write across tables.
  const admin = createSupabaseAdmin();
  const result = await runMatching(admin);
  return NextResponse.json({ ok: true, ...result });
}
