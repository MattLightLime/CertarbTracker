import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { getGotoAccessToken } from "@/lib/goto/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/debug/goto
 *
 * Authenticated diagnostic. Calls every identity / account endpoint we know
 * about with the user's access token and returns the raw responses, so we
 * can find which field carries the GoTo accountKey.
 *
 * Safe to call: read-only, exposes only data the token already has access to.
 */
export async function GET() {
  const auth = createSupabaseServer();
  const {
    data: { user },
  } = await auth.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  let access_token: string;
  try {
    const tokens = await getGotoAccessToken(createSupabaseAdmin());
    access_token = tokens.access_token;
  } catch (err) {
    return NextResponse.json(
      { ok: false, where: "token_refresh", error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }

  const probes = [
    "https://api.goto.com/admin/rest/v1/me",
    "https://api.goto.com/admin/rest/v1/accounts",
    "https://api.goto.com/admin/rest/v1/me/accounts",
    "https://api.goto.com/admin/rest/v1/lines",
    "https://api.goto.com/identity/v1/Users/me",
    "https://api.goto.com/users/v1/me",
    "https://api.goto.com/users/v1/users/me",
    "https://api.goto.com/users/v1/lines",
    "https://api.goto.com/voice-admin/v1/me",
    "https://api.goto.com/voice-admin/v1/accounts",
  ];

  const results = await Promise.all(
    probes.map(async (url) => {
      try {
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${access_token}`, Accept: "application/json" },
        });
        const text = await res.text();
        let body: unknown = text;
        try {
          body = JSON.parse(text);
        } catch {
          // leave as text
        }
        return { url, status: res.status, body };
      } catch (err) {
        return { url, error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );

  return NextResponse.json({ ok: true, results });
}
