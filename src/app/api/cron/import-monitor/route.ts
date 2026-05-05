import { NextResponse } from "next/server";
import { cronAuthorized } from "@/lib/auth/cron";
import { createSupabaseAdmin } from "@/lib/supabase/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/cron/import-monitor
 *
 * Daily check that GoTo CSV imports are arriving on schedule. Logs a
 * warning entry to data_sync_log if no successful goto_csv_* import has
 * landed in the last 36 hours. Surfaces in the dashboard import page as
 * a stale-data banner.
 *
 * Schedule via vercel.json. Doesn't email/text — just records the warning.
 */
export async function GET(req: Request) {
  if (!cronAuthorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const supabase = createSupabaseAdmin();
  const cutoff = new Date(Date.now() - 36 * 60 * 60 * 1000).toISOString();

  const { data: recent } = await supabase
    .from("data_sync_log")
    .select("started_at, sync_type, status")
    .in("sync_type", ["goto_csv_import", "goto_csv_fetch", "csv_import"])
    .in("status", ["completed", "partial"])
    .gte("started_at", cutoff)
    .order("started_at", { ascending: false })
    .limit(1);

  const stale = !recent || recent.length === 0;

  if (stale) {
    await supabase.from("data_sync_log").insert({
      sync_type: "import_monitor",
      source_table: "_monitor",
      status: "partial",
      error_details: {
        warning: "No GoTo CSV import in the last 36 hours",
        checked_at: new Date().toISOString(),
      },
      completed_at: new Date().toISOString(),
    });
  }

  return NextResponse.json({
    ok: true,
    stale,
    last_import: recent?.[0]?.started_at ?? null,
  });
}
