import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { getGotoAccessToken } from "@/lib/goto/auth";
import { getGotoUserInfo } from "@/lib/goto/calls";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Round 3 probe: hunt for an admin-level call-history endpoint that
 * returns ALL calls (queue, AI receptionist, missed, etc), not just
 * those answered by a specific user. Look for an endpoint that returns
 * any of the customer phones the user reported missing:
 *   4235132697 (VONORE TN), 5038822517 (LP PORTLAND), 6152127301 (SPRINGFIELD TN)
 */
export async function GET() {
  const auth = createSupabaseServer();
  const {
    data: { user },
  } = await auth.auth.getUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const tokens = await getGotoAccessToken(createSupabaseAdmin());
  const info = await getGotoUserInfo(tokens);
  const accountKey = info.accountKey ?? "";

  const headers = {
    Authorization: `Bearer ${tokens.access_token}`,
    Accept: "application/json",
  };

  const until = new Date();
  const since = new Date(until.getTime() - 86_400_000); // last 24h
  const fIso = encodeURIComponent(since.toISOString());
  const tIso = encodeURIComponent(until.toISOString());
  const ak = encodeURIComponent(accountKey);

  // Marker phones to scan responses for — if any of these appear in a response,
  // that endpoint sees the queue-routed calls we want.
  const lookFor = ["4235132697", "5038822517", "6152127301", "6298382696", "6294982042"];

  const probes = [
    // Generic call reports / history with various roots
    `https://api.goto.com/call-reports/v1/calls?accountKey=${ak}&from=${fIso}&to=${tIso}`,
    `https://api.goto.com/call-reports/v1/reports?accountKey=${ak}&from=${fIso}&to=${tIso}`,
    `https://api.goto.com/cr/v1/reports/calls?accountKey=${ak}&from=${fIso}&to=${tIso}`,
    `https://api.goto.com/cr/v1/account/${ak}/calls?from=${fIso}&to=${tIso}`,
    // Admin variants
    `https://api.goto.com/admin/rest/v1/accounts/${ak}/calls?from=${fIso}&to=${tIso}`,
    `https://api.goto.com/admin/rest/v1/account/${ak}/calls?from=${fIso}&to=${tIso}`,
    `https://api.goto.com/admin/rest/v1/calls?accountKey=${ak}&from=${fIso}&to=${tIso}`,
    `https://api.goto.com/admin/v1/call-history?accountKey=${ak}&from=${fIso}&to=${tIso}`,
    // Voice admin (we know /voice-admin/v1/accounts/{key} returns 200)
    `https://api.goto.com/voice-admin/v1/accounts/${ak}/calls?from=${fIso}&to=${tIso}`,
    `https://api.goto.com/voice-admin/v1/accounts/${ak}/call-history?from=${fIso}&to=${tIso}`,
    `https://api.goto.com/voice-admin/v1/accounts/${ak}/queues`,
    `https://api.goto.com/voice-admin/v1/accounts/${ak}/dial-plans`,
    `https://api.goto.com/voice-admin/v1/accounts/${ak}/extensions`,
    // Queue caller paths
    `https://api.goto.com/queue-caller/v1/accounts/${ak}/queues`,
    `https://api.goto.com/queue-caller/v1/queues?accountKey=${ak}`,
    `https://api.goto.com/queue-caller/v1/queues/calls?accountKey=${ak}`,
    // CC analytics
    `https://api.goto.com/cc-analytics/v1/accounts/${ak}/agents`,
    `https://api.goto.com/cc-analytics/v1/agents?accountKey=${ak}`,
    `https://api.goto.com/cc-analytics/v1/queues?accountKey=${ak}`,
    // Last-chance shapes
    `https://api.goto.com/call-history/v1/calls?accountKey=${ak}&from=${fIso}&to=${tIso}&includeAll=true`,
    `https://api.goto.com/call-history/v1/calls?accountKey=${ak}&from=${fIso}&to=${tIso}&filter=all`,
    `https://api.goto.com/call-history/v1/calls?accountKey=${ak}&from=${fIso}&to=${tIso}&queueOnly=true`,
    `https://api.goto.com/call-history/v1/calls/all?accountKey=${ak}&from=${fIso}&to=${tIso}`,
    `https://api.goto.com/call-history/v1/account/${ak}/calls?from=${fIso}&to=${tIso}`,
    // Reports namespace
    `https://api.goto.com/reports/v1/calls?accountKey=${ak}&from=${fIso}&to=${tIso}`,
    `https://api.goto.com/reports/v1/call-history?accountKey=${ak}&from=${fIso}&to=${tIso}`,
  ];

  const results = await Promise.all(
    probes.map(async (url) => {
      try {
        const res = await fetch(url, { headers });
        const text = await res.text();
        let body: unknown = text;
        try { body = JSON.parse(text); } catch { /* keep */ }

        // Did this response contain any of the marker phones?
        const hits = lookFor.filter((p) => text.includes(p));

        // Sample item count
        let itemCount: number | null = null;
        if (typeof body === "object" && body !== null) {
          const obj = body as { items?: unknown[]; results?: unknown[]; data?: unknown[] };
          if (Array.isArray(obj.items)) itemCount = obj.items.length;
          else if (Array.isArray(obj.results)) itemCount = obj.results.length;
          else if (Array.isArray(obj.data)) itemCount = obj.data.length;
        }

        // Truncate response body for readability
        if (typeof body === "object" && body !== null) {
          const obj = body as { items?: unknown[]; results?: unknown[]; data?: unknown[] };
          if (Array.isArray(obj.items)) obj.items = obj.items.slice(0, 1);
          if (Array.isArray(obj.results)) obj.results = obj.results.slice(0, 1);
          if (Array.isArray(obj.data)) obj.data = obj.data.slice(0, 1);
        }
        return {
          url,
          status: res.status,
          itemCount,
          markerHits: hits,
          sample: typeof body === "string" ? body.slice(0, 200) : body,
        };
      } catch (err) {
        return { url, error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );

  // Sort: 200 with marker hits first, then 200 with items, then 200, then errors
  results.sort((a, b) => {
    const aOk = "status" in a && a.status === 200 ? 1 : 0;
    const bOk = "status" in b && b.status === 200 ? 1 : 0;
    const aHits = "markerHits" in a ? (a.markerHits?.length ?? 0) : 0;
    const bHits = "markerHits" in b ? (b.markerHits?.length ?? 0) : 0;
    if (aHits !== bHits) return bHits - aHits;
    if (aOk !== bOk) return bOk - aOk;
    return 0;
  });

  return NextResponse.json({ accountKey, results });
}
