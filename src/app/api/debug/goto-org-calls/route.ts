import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { getGotoAccessToken } from "@/lib/goto/auth";
import { getGotoUserInfo } from "@/lib/goto/calls";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/debug/goto-org-calls
 *
 * Probes account-/organization-level call history endpoints. The plain
 * /call-history/v1/calls endpoint silently filters to the authenticated
 * user; we need one that returns calls across the whole org including
 * shared queues and other agents' lines.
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
  const orgKey = info.organizationKey ?? "";

  const until = new Date();
  const since = new Date(until.getTime() - 86_400_000);
  const fromIso = encodeURIComponent(since.toISOString());
  const toIso = encodeURIComponent(until.toISOString());

  const probes: Array<{ method: "GET" | "POST"; url: string; body?: string }> = [
    // Variants of /call-history/v1 with different scoping params
    { method: "GET", url: `https://api.goto.com/call-history/v1/calls?accountKey=${encodeURIComponent(accountKey)}&from=${fromIso}&to=${toIso}&scope=account` },
    { method: "GET", url: `https://api.goto.com/call-history/v1/calls?accountKey=${encodeURIComponent(accountKey)}&from=${fromIso}&to=${toIso}&allUsers=true` },
    { method: "GET", url: `https://api.goto.com/call-history/v1/accounts/${encodeURIComponent(accountKey)}/calls?from=${fromIso}&to=${toIso}` },
    { method: "GET", url: `https://api.goto.com/call-history/v1/organizations/${encodeURIComponent(accountKey)}/calls?from=${fromIso}&to=${toIso}` },
    // /admin and /voice-admin paths
    { method: "GET", url: `https://api.goto.com/admin/v1/accounts/${encodeURIComponent(accountKey)}/calls?from=${fromIso}&to=${toIso}` },
    { method: "GET", url: `https://api.goto.com/voice-admin/v1/accounts/${encodeURIComponent(accountKey)}/calls?from=${fromIso}&to=${toIso}` },
    { method: "GET", url: `https://api.goto.com/voice-admin/v1/calls?accountKey=${encodeURIComponent(accountKey)}&from=${fromIso}&to=${toIso}` },
    { method: "GET", url: `https://api.goto.com/voice-admin/v1/accounts/${encodeURIComponent(accountKey)}` },
    { method: "GET", url: `https://api.goto.com/voice-admin/v1/lines?accountKey=${encodeURIComponent(accountKey)}` },
    { method: "GET", url: `https://api.goto.com/voice-admin/v1/queues?accountKey=${encodeURIComponent(accountKey)}` },
    // Contact center analytics
    { method: "GET", url: `https://api.goto.com/cc-analytics/v1/calls?accountKey=${encodeURIComponent(accountKey)}&from=${fromIso}&to=${toIso}` },
    { method: "GET", url: `https://api.goto.com/cc-analytics/v1/accounts/${encodeURIComponent(accountKey)}/calls?from=${fromIso}&to=${toIso}` },
    // Queue caller
    { method: "GET", url: `https://api.goto.com/queue-caller/v1/queues?accountKey=${encodeURIComponent(accountKey)}` },
    { method: "GET", url: `https://api.goto.com/queue-caller/v1/calls?accountKey=${encodeURIComponent(accountKey)}` },
    // Call reports v1 — GET variants (the POST one returned 403 with our read-only scope)
    { method: "GET", url: `https://api.goto.com/call-reports/v1/calls?accountKey=${encodeURIComponent(accountKey)}&from=${fromIso}&to=${toIso}` },
    { method: "GET", url: `https://api.goto.com/call-reports/v1/reports/calls?accountKey=${encodeURIComponent(accountKey)}&from=${fromIso}&to=${toIso}` },
    { method: "GET", url: `https://api.goto.com/cr/v1/calls?accountKey=${encodeURIComponent(accountKey)}&from=${fromIso}&to=${toIso}` },
    // Lines/users at the account level (to confirm we can list other agents)
    { method: "GET", url: `https://api.goto.com/users/v1/users?accountKey=${encodeURIComponent(accountKey)}` },
    { method: "GET", url: `https://api.goto.com/users/v1/lines?accountKey=${encodeURIComponent(accountKey)}` },
  ];

  const results = await Promise.all(
    probes.map(async (p) => {
      try {
        const res = await fetch(p.url, {
          method: p.method,
          headers: {
            Authorization: `Bearer ${tokens.access_token}`,
            Accept: "application/json",
            ...(p.body ? { "Content-Type": "application/json" } : {}),
          },
          ...(p.body ? { body: p.body } : {}),
        });
        const text = await res.text();
        let body: unknown = text;
        try {
          body = JSON.parse(text);
        } catch {
          /* keep as text */
        }
        // Trim large arrays so the response is readable
        if (typeof body === "object" && body !== null) {
          const obj = body as { items?: unknown[]; results?: unknown[]; data?: unknown[] };
          if (Array.isArray(obj.items)) {
            obj.items = obj.items.slice(0, 2);
            (obj as Record<string, unknown>)._itemCount = `truncated to 2`;
          }
        }
        return { url: p.url, method: p.method, status: res.status, body };
      } catch (err) {
        return { url: p.url, method: p.method, error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );

  return NextResponse.json({ accountKey, orgKey, results });
}
