import { NextResponse } from "next/server";
import { cronAuthorized } from "@/lib/auth/cron";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/cron/sync-ads
 *
 * Phase 4 stub. Pulls daily spend from Google Ads + Meta Ads + Google LSA
 * and upserts into `marketing_spend`. Wire up by:
 *
 *   1. Implementing `pullGoogleAdsSpend()` against the Google Ads REST API.
 *      OAuth2 refresh-token flow, client-customer-id header.
 *   2. Implementing `pullMetaSpend()` against Graph API /act_<id>/insights.
 *   3. Implementing `pullLsaSpend()` against Local Services REST.
 *   4. Mapping each row → upsert on (lead_source_id, period_start, period_type).
 *
 * Schedule via vercel.json:
 *   { "crons": [{ "path": "/api/cron/sync-ads", "schedule": "0 7 * * *" }] }
 */
export async function GET(req: Request) {
  if (!cronAuthorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  return NextResponse.json(
    {
      ok: false,
      stub: true,
      phase: 4,
      message:
        "Implement Google Ads / Meta Ads / Google LSA spend pull. See route source for details.",
    },
    { status: 501 },
  );
}
