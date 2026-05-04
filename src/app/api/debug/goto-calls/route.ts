import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { getGotoAccessToken } from "@/lib/goto/auth";
import { getGotoUserInfo } from "@/lib/goto/calls";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/debug/goto-calls
 *
 * Pulls a small slice of calls from GoTo's /call-history/v1/calls endpoint
 * and returns the first 3 raw call objects so we can see the actual field
 * shape (callerNumber vs from.number, etc).
 *
 * Authenticated; read-only.
 */
export async function GET() {
  const auth = createSupabaseServer();
  const {
    data: { user },
  } = await auth.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const tokens = await getGotoAccessToken(createSupabaseAdmin());
  const userInfo = await getGotoUserInfo(tokens);
  const accountKey = userInfo.accountKey;
  if (!accountKey) {
    return NextResponse.json({ error: "no accountKey", userInfo }, { status: 500 });
  }

  // Last 24 hours.
  const until = new Date();
  const since = new Date(until.getTime() - 86_400_000);
  const url = `https://api.goto.com/call-history/v1/calls?accountKey=${encodeURIComponent(accountKey)}&from=${encodeURIComponent(since.toISOString())}&to=${encodeURIComponent(until.toISOString())}`;

  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${tokens.access_token}`,
      Accept: "application/json",
    },
  });
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }

  // Trim to first 3 items so the response is readable.
  if (typeof body === "object" && body !== null) {
    const obj = body as { items?: unknown[]; results?: unknown[]; data?: unknown[] };
    if (Array.isArray(obj.items)) obj.items = obj.items.slice(0, 3);
    if (Array.isArray(obj.results)) obj.results = obj.results.slice(0, 3);
    if (Array.isArray(obj.data)) obj.data = obj.data.slice(0, 3);
  }

  return NextResponse.json({
    accountKey,
    requestUrl: url,
    status: res.status,
    body,
  });
}
