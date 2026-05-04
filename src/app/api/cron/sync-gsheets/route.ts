import { NextResponse } from "next/server";
import { cronAuthorized } from "@/lib/auth/cron";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/cron/sync-gsheets
 *
 * Phase 6 stub. Reads Jobber data from a Google Sheet that Zapier
 * auto-populates daily, and runs it through the same parsers as the
 * CSV upload route.
 *
 * Auth via service-account JWT (GOOGLE_SHEETS_CLIENT_EMAIL +
 * GOOGLE_SHEETS_PRIVATE_KEY). Sheet IDs and ranges configured per kind
 * via JOBBER_QUOTES_SHEET_ID / _RANGE etc. env vars.
 *
 * Implementation outline:
 *   1. Fetch values for each kind via Sheets API.
 *   2. Convert array-of-arrays → array-of-objects keyed by header row.
 *   3. Run through parseJobberQuotes / parseJobberJobs / parseJobberInvoices.
 *   4. Upsert and write data_sync_log.
 */
export async function GET(req: Request) {
  if (!cronAuthorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  return NextResponse.json(
    {
      ok: false,
      stub: true,
      phase: 6,
      message: "Implement Google Sheets Jobber pull. See route source for details.",
    },
    { status: 501 },
  );
}
