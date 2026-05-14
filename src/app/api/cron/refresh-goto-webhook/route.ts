import { NextResponse } from "next/server";
import { cronAuthorized } from "@/lib/auth/cron";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { setupGotoWebhook } from "@/lib/goto/webhook-setup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const WEBHOOK_URL = "https://certarb-web-tracking.vercel.app/api/webhooks/goto";

/**
 * GET /api/cron/refresh-goto-webhook
 *
 * GoTo notification channels expire — there's no permanent registration. A
 * channel set up once and left alone silently stops delivering after a few
 * days (which is exactly what happened: the May 5 channel was dead by May 14).
 *
 * This cron re-runs the full webhook setup on a schedule so a fresh channel
 * is always in place. Re-registering is idempotent from our side — each run
 * mints a new channel + subscription and logs it to data_sync_log; the call
 * sync remains the safety net regardless.
 */
export async function GET(req: Request) {
  if (!cronAuthorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const supabase = createSupabaseAdmin();
  const result = await setupGotoWebhook(supabase, WEBHOOK_URL);
  return NextResponse.json(result, { status: result.ok ? 200 : 500 });
}
