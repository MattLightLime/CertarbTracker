import { NextResponse } from "next/server";
import { cronAuthorized } from "@/lib/auth/cron";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/cron/sync-goto
 *
 * Phase 3 stub. Pulls call records from GoTo Connect's call-history API,
 * maps Participants → lead_source via GOTO_LABEL_TO_SOURCE, and upserts
 * into `call_records` + creates `leads` rows for unique callers.
 *
 *  - Auth: OAuth2 with refresh token (GOTO_* env vars).
 *  - Endpoint: GET https://api.jive.com/call-reports/v2/reports
 *  - Use `since` cursor to avoid re-pulling old calls.
 *  - Idempotent on (source_system='goto', external_id=<call id>).
 *
 * Schedule via vercel.json (Pro tier for sub-daily):
 *   { "path": "/api/cron/sync-goto", "schedule": "0 *\/6 * * *" }
 */
export async function GET(req: Request) {
  if (!cronAuthorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  return NextResponse.json(
    {
      ok: false,
      stub: true,
      phase: 3,
      message: "Implement GoTo call-history pull. See route source for details.",
    },
    { status: 501 },
  );
}
