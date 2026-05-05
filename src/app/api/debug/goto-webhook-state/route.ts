import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { getGotoAccessToken } from "@/lib/goto/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Inspect the live state of our GoTo webhook channel + subscription. Helps
 * diagnose why events aren't firing despite a 201 Created on subscription.
 */
export async function GET() {
  const auth = createSupabaseServer();
  const {
    data: { user },
  } = await auth.auth.getUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const supabase = createSupabaseAdmin();
  const { data: latest } = await supabase
    .from("data_sync_log")
    .select("error_details")
    .eq("sync_type", "goto_webhook_channel")
    .eq("status", "completed")
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  const stored = latest?.error_details as
    | { channelId?: string; webhookUrl?: string; subscriptions?: Array<{ body?: string; status?: number; ok?: boolean }> }
    | null;
  const channelId = stored?.channelId;
  if (!channelId) {
    return NextResponse.json({ error: "no channel registered yet" }, { status: 404 });
  }

  // Extract subscription id from the previously-saved 201 body, if present.
  const successBody = stored?.subscriptions?.find((s) => s?.status === 201)?.body ?? "";
  const idMatch = successBody.match(/"id"\s*:\s*"([^"]+)"/);
  const subscriptionId = idMatch?.[1] ?? null;

  const tokens = await getGotoAccessToken(supabase);
  const headers = {
    Authorization: `Bearer ${tokens.access_token}`,
    Accept: "application/json",
  };

  const probes = [
    { url: `https://api.goto.com/notification-channel/v1/channels/${channelId}`, label: "channel_state" },
    { url: `https://api.goto.com/notification-channel/v1/channels/${channelId}/Webhook`, label: "channel_webhook" },
    { url: `https://api.goto.com/call-history/v1/subscriptions${subscriptionId ? `/${encodeURIComponent(subscriptionId)}` : ""}`, label: "subscription_state" },
  ];

  const results = await Promise.all(
    probes.map(async (p) => {
      const res = await fetch(p.url, { headers });
      const text = await res.text();
      let body: unknown = text;
      try { body = JSON.parse(text); } catch { /* keep raw */ }
      return { label: p.label, url: p.url, status: res.status, body };
    }),
  );

  // Also probe whether our webhook is publicly reachable
  const webhookUrl = stored?.webhookUrl;
  let webhookReachable: { status: number; body: string } | null = null;
  if (webhookUrl) {
    try {
      const res = await fetch(webhookUrl, { method: "GET" });
      const text = await res.text();
      webhookReachable = { status: res.status, body: text.slice(0, 200) };
    } catch (err) {
      webhookReachable = { status: 0, body: err instanceof Error ? err.message : String(err) };
    }
  }

  // Recent webhook events received
  const { data: recentEvents } = await supabase
    .from("data_sync_log")
    .select("started_at, error_details")
    .eq("sync_type", "goto_webhook_event")
    .order("started_at", { ascending: false })
    .limit(3);

  return NextResponse.json({
    channelId,
    subscriptionId,
    webhookUrl,
    webhookReachable,
    probes: results,
    recent_events: recentEvents,
    recent_event_count: recentEvents?.length ?? 0,
  });
}
