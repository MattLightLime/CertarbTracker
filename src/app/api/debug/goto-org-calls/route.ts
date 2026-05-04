import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { getGotoAccessToken } from "@/lib/goto/auth";
import { getGotoUserInfo } from "@/lib/goto/calls";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Round 2: list users in the account, then probe call-history per-user.
 * Also probe voice-admin sub-paths to find the queues/lines listing.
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
  const info = await getGotoUserInfo(tokens);
  const accountKey = info.accountKey ?? "";

  const headers = {
    Authorization: `Bearer ${tokens.access_token}`,
    Accept: "application/json",
  };

  // 1. Get FULL user list (no truncation)
  const usersRes = await fetch(
    `https://api.goto.com/users/v1/users?accountKey=${encodeURIComponent(accountKey)}&pageSize=200`,
    { headers },
  );
  const usersText = await usersRes.text();
  const usersBody = safeJson(usersText) as { items?: Array<{ userKey?: string; userId?: string; primaryEmail?: string }> } | null;
  const users = usersBody?.items ?? [];

  // 2. For each user, try call-history with userKey
  const until = new Date();
  const since = new Date(until.getTime() - 30 * 86_400_000); // 30 days
  const fromIso = encodeURIComponent(since.toISOString());
  const toIso = encodeURIComponent(until.toISOString());

  const perUser = await Promise.all(
    users.slice(0, 10).map(async (u) => {
      const userKey = u.userKey;
      if (!userKey) return { user: u, error: "no userKey" };
      const url = `https://api.goto.com/call-history/v1/calls?accountKey=${encodeURIComponent(accountKey)}&userKey=${encodeURIComponent(userKey)}&from=${fromIso}&to=${toIso}&pageSize=5`;
      const res = await fetch(url, { headers });
      const text = await res.text();
      let body: unknown = text;
      try { body = JSON.parse(text); } catch { /* keep as text */ }
      // Trim items
      if (typeof body === "object" && body !== null) {
        const obj = body as { items?: unknown[] };
        if (Array.isArray(obj.items)) {
          obj.items = obj.items.slice(0, 1);
        }
      }
      return { userKey, status: res.status, sample: body };
    }),
  );

  // 3. Voice-admin sub-paths (we know /voice-admin/v1/accounts/{key} works)
  const voiceAdminProbes = [
    `https://api.goto.com/voice-admin/v1/accounts/${accountKey}/users`,
    `https://api.goto.com/voice-admin/v1/accounts/${accountKey}/lines`,
    `https://api.goto.com/voice-admin/v1/accounts/${accountKey}/queues`,
    `https://api.goto.com/voice-admin/v1/accounts/${accountKey}/extensions`,
    `https://api.goto.com/voice-admin/v1/accounts/${accountKey}/auto-attendants`,
    `https://api.goto.com/voice-admin/v1/accounts/${accountKey}/phone-numbers`,
    `https://api.goto.com/voice-admin/v1/accounts/${accountKey}/dids`,
  ];
  const voiceAdminResults = await Promise.all(
    voiceAdminProbes.map(async (url) => {
      const res = await fetch(url, { headers });
      const text = await res.text();
      let body: unknown = text;
      try { body = JSON.parse(text); } catch { /* keep as text */ }
      if (typeof body === "object" && body !== null) {
        const obj = body as { items?: unknown[] };
        if (Array.isArray(obj.items)) obj.items = obj.items.slice(0, 3);
      }
      return { url, status: res.status, body };
    }),
  );

  // 4. Try call-history with no userKey but in different shapes that might broaden scope
  const broadScope = [
    `https://api.goto.com/call-history/v1/account/${accountKey}/calls?from=${fromIso}&to=${toIso}`,
    `https://api.goto.com/call-history/v1/calls?accountKey=${accountKey}&from=${fromIso}&to=${toIso}&context=ACCOUNT`,
    `https://api.goto.com/call-history/v1/calls?accountKey=${accountKey}&from=${fromIso}&to=${toIso}&perspective=account`,
  ];
  const broadScopeResults = await Promise.all(
    broadScope.map(async (url) => {
      const res = await fetch(url, { headers });
      const text = await res.text();
      let body: unknown = text;
      try { body = JSON.parse(text); } catch { /* keep as text */ }
      return { url, status: res.status, body };
    }),
  );

  return NextResponse.json({
    accountKey,
    user_count: users.length,
    users: users.map((u) => ({ userKey: u.userKey, primaryEmail: u.primaryEmail })),
    per_user_call_history: perUser,
    voice_admin: voiceAdminResults,
    broad_scope: broadScopeResults,
  });
}

function safeJson(t: string): unknown {
  try { return JSON.parse(t); } catch { return null; }
}
