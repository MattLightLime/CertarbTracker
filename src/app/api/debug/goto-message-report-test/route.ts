import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { getGotoAccessToken } from "@/lib/goto/auth";
import { getGotoUserInfo } from "@/lib/goto/calls";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/debug/goto-message-report-test
 *
 * The call sync works off an account-wide reporting API:
 *   GET /call-events-report/v1/report-summaries?accountKey=&startTime=&endTime=
 *
 * The GoTo portal apparently has an inbound-messages report that looks
 * identical to the call log — so there should be a parallel reporting
 * endpoint. This probe mirrors the call-report request against every
 * plausible "messages report" base path. A 2xx with items = we found the
 * account-wide messages sync path (no per-line 403, no webhook needed).
 *
 * Each base path is tried with /report-summaries and a couple of bare
 * variants, using the SAME query params the call report uses.
 */
export async function GET() {
  const auth = createSupabaseServer();
  const {
    data: { user },
  } = await auth.auth.getUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const supabase = createSupabaseAdmin();
  const tokens = await getGotoAccessToken(supabase);
  const info = await getGotoUserInfo(tokens);
  const accountKey = (info.accountKey ?? "").trim();
  if (!accountKey) {
    return NextResponse.json({ error: "no accountKey discovered" }, { status: 500 });
  }

  // Same 30-day window + params shape the call report uses.
  const until = new Date();
  const since = new Date(until.getTime() - 30 * 86_400_000);

  // Base paths to try — mirrors "call-events-report/v1". The call report's
  // resource is /report-summaries; try that plus a couple bare variants.
  const basePaths = [
    "message-events-report/v1",
    "messaging-events-report/v1",
    "messages-report/v1",
    "message-report/v1",
    "messaging-report/v1",
    "sms-events-report/v1",
    "sms-report/v1",
    "messaging/v1",
    "message-history/v1",
  ];
  const resources = ["report-summaries", "reports", "summaries", ""];

  const attempts: Array<{ url: string; status: number; body: string }> = [];

  const probe = async (url: string) => {
    const u = new URL(url);
    u.searchParams.set("accountKey", accountKey);
    u.searchParams.set("startTime", since.toISOString());
    u.searchParams.set("endTime", until.toISOString());
    u.searchParams.set("pageSize", "10");
    const res = await fetch(u.toString(), {
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        Accept: "application/json",
      },
    });
    const text = await res.text();
    attempts.push({ url: u.toString().replace(/accountKey=[^&]+/, "accountKey=…"), status: res.status, body: text.slice(0, 400) });
    return res.status;
  };

  for (const base of basePaths) {
    for (const resource of resources) {
      const url = resource
        ? `https://api.goto.com/${base}/${resource}`
        : `https://api.goto.com/${base}`;
      await probe(url);
    }
  }

  // Verdict: a 2xx anywhere = found it. A 405/400 (vs 404) means the path
  // exists but wants different params — also worth surfacing.
  const hit = attempts.find((a) => a.status >= 200 && a.status < 300);
  const closeMisses = attempts.filter((a) => a.status === 400 || a.status === 405 || a.status === 403);
  const verdict = hit
    ? `FOUND — ${hit.url.split("?")[0]} returned ${hit.status}. This is the account-wide messages report; wire a sync button to it.`
    : closeMisses.length > 0
      ? `CLOSE — no 2xx, but ${closeMisses.length} path(s) returned 400/403/405 (exist but want different params/permissions). Check those in attempts.`
      : "NO HIT — every candidate 404'd. The messages report endpoint name isn't among the guesses; grab the real URL from the GoTo portal's DevTools Network tab.";

  return NextResponse.json({
    accountKey_used: `${accountKey.slice(0, 6)}…(len ${accountKey.length})`,
    window: { since: since.toISOString(), until: until.toISOString() },
    verdict,
    // Surface non-404s first — those are the interesting ones.
    attempts: [...attempts].sort((a, b) => {
      const rank = (s: number) => (s === 404 ? 1 : 0);
      return rank(a.status) - rank(b.status);
    }),
  });
}
