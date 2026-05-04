import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { syncGotoCalls } from "@/lib/goto/sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /api/sync/goto — manually trigger a GoTo sync from the UI.
 * Authenticated users only. Service-role client does the writes.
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
  const result = await syncGotoCalls(admin);
  return NextResponse.json(result, { status: result.ok ? 200 : 500 });
}
