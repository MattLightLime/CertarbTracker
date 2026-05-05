import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { getGotoAccessToken } from "@/lib/goto/auth";
import { getGotoUserInfo } from "@/lib/goto/calls";
import {
  fetchCallReport,
  listCallReportSummaries,
} from "@/lib/goto/reports";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/debug/goto-report-sample?days=1
 *
 * Returns:
 *   - first 3 call summaries from the time window
 *   - full raw report payload for each
 * Helps diagnose why the parser isn't finding customer phones in
 * participants — we get to see GoTo's actual field names + types.
 */
export async function GET(req: Request) {
  const auth = createSupabaseServer();
  const {
    data: { user },
  } = await auth.auth.getUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const url = new URL(req.url);
  const days = Math.min(7, Math.max(1, Number(url.searchParams.get("days") ?? 1)));

  const tokens = await getGotoAccessToken(createSupabaseAdmin());
  const info = await getGotoUserInfo(tokens);
  const accountKey = (info.accountKey ?? "").trim();
  if (!accountKey) {
    return NextResponse.json({ error: "no accountKey" }, { status: 500 });
  }

  const until = new Date();
  const since = new Date(until.getTime() - days * 86_400_000);

  const summaries = await listCallReportSummaries(tokens, accountKey, since, until);
  const sample = summaries.slice(0, 3);
  const reports = await Promise.all(
    sample.map(async (s) => ({
      conversationSpaceId: s.conversationSpaceId,
      summary: s,
      report: await fetchCallReport(tokens, s.conversationSpaceId),
    })),
  );

  return NextResponse.json({
    accountKey,
    window: { since: since.toISOString(), until: until.toISOString() },
    total_summaries: summaries.length,
    sample_count: reports.length,
    reports,
  });
}
