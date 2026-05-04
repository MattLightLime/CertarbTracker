import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { getGotoAccessToken } from "@/lib/goto/auth";
import { getGotoUserInfo, listGotoUserKeys } from "@/lib/goto/calls";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/setup/goto-webhook — register a notification channel with GoTo
 * pointing at our /api/webhooks/goto receiver, then subscribe each user's
 * call events to it.
 *
 * GET /api/setup/goto-webhook — show current channel state (last successful
 * registration logged in data_sync_log).
 *
 * DELETE /api/setup/goto-webhook — best-effort cleanup of an existing channel.
 *
 * Authenticated users only.
 */

const NOTIFICATION_CHANNEL_API = "https://api.goto.com/notification-channel/v1/channels";

export async function GET() {
  const auth = createSupabaseServer();
  const {
    data: { user },
  } = await auth.auth.getUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const supabase = createSupabaseAdmin();
  const { data } = await supabase
    .from("data_sync_log")
    .select("*")
    .eq("sync_type", "goto_webhook_channel")
    .eq("status", "completed")
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!data) {
    return NextResponse.json({ active: false });
  }
  return NextResponse.json({
    active: true,
    registered_at: data.completed_at ?? data.started_at,
    details: data.error_details,
  });
}

export async function POST(req: Request) {
  const auth = createSupabaseServer();
  const {
    data: { user },
  } = await auth.auth.getUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const supabase = createSupabaseAdmin();
  const tokens = await getGotoAccessToken(supabase);
  const info = await getGotoUserInfo(tokens);
  const accountKey = info.accountKey;
  if (!accountKey) {
    return NextResponse.json(
      { error: "no accountKey discovered from GoTo identity" },
      { status: 500 },
    );
  }

  // Determine our public webhook URL.
  const proto = req.headers.get("x-forwarded-proto") ?? "https";
  const host =
    req.headers.get("x-forwarded-host") ??
    req.headers.get("host") ??
    "certarb-web-tracking.vercel.app";
  const webhookUrl = `${proto}://${host}/api/webhooks/goto`;

  // Step 1: create a notification channel.
  const channelRes = await fetch(NOTIFICATION_CHANNEL_API, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tokens.access_token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      channelType: "Webhook",
      channelData: { webhookUrl },
    }),
  });
  const channelText = await channelRes.text();
  let channel: { channelId?: string } = {};
  try {
    channel = JSON.parse(channelText);
  } catch {
    /* keep raw text */
  }
  if (!channelRes.ok || !channel.channelId) {
    return NextResponse.json(
      {
        ok: false,
        step: "create_channel",
        status: channelRes.status,
        body: channelText.slice(0, 800),
        webhookUrl,
      },
      { status: 500 },
    );
  }
  const channelId = channel.channelId;

  // Step 2: subscribe each user's call events to this channel.
  const userKeys = await listGotoUserKeys(tokens, accountKey);
  const subscriptions: Array<{ userKey: string; status: number; ok: boolean; body: string }> = [];

  // Try a few candidate subscription endpoints. The first that returns 2xx wins.
  const subscriptionCandidates = (uk: string) => [
    {
      url: `https://api.goto.com/call-events/v1/notifications/${uk}`,
      body: { channelIds: [channelId] },
    },
    {
      url: `https://api.goto.com/call-events/v1/notifications/${uk}/calls`,
      body: { channelIds: [channelId] },
    },
    {
      url: `https://api.goto.com/call-history/v1/notifications/${uk}`,
      body: { channelIds: [channelId] },
    },
  ];

  for (const uk of userKeys) {
    let success = false;
    for (const c of subscriptionCandidates(uk)) {
      const res = await fetch(c.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokens.access_token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(c.body),
      });
      const body = await res.text();
      subscriptions.push({ userKey: uk, status: res.status, ok: res.ok, body: body.slice(0, 300) });
      if (res.ok) {
        success = true;
        break;
      }
    }
    if (!success) {
      // Don't fail the whole setup — record and continue.
    }
  }

  const successfulSubscriptions = subscriptions.filter((s) => s.ok);

  // Persist the channel info for status display + later teardown.
  await supabase.from("data_sync_log").insert({
    sync_type: "goto_webhook_channel",
    source_table: "_webhook",
    status: successfulSubscriptions.length > 0 ? "completed" : "partial",
    error_details: {
      channelId,
      webhookUrl,
      userKeys,
      subscriptions,
      successful_subscriptions: successfulSubscriptions.length,
    },
    completed_at: new Date().toISOString(),
  });

  return NextResponse.json({
    ok: true,
    channelId,
    webhookUrl,
    user_count: userKeys.length,
    successful_subscriptions: successfulSubscriptions.length,
    subscriptions,
  });
}

export async function DELETE() {
  const auth = createSupabaseServer();
  const {
    data: { user },
  } = await auth.auth.getUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const supabase = createSupabaseAdmin();
  const { data } = await supabase
    .from("data_sync_log")
    .select("error_details")
    .eq("sync_type", "goto_webhook_channel")
    .eq("status", "completed")
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  const channelId = (data?.error_details as { channelId?: string } | null)?.channelId;
  if (!channelId) return NextResponse.json({ ok: true, deleted: false, reason: "no channel found" });

  const tokens = await getGotoAccessToken(supabase);
  const res = await fetch(`${NOTIFICATION_CHANNEL_API}/${channelId}`, {
    method: "DELETE",
    headers: {
      Authorization: `Bearer ${tokens.access_token}`,
      Accept: "application/json",
    },
  });

  await supabase.from("data_sync_log").insert({
    sync_type: "goto_webhook_channel",
    source_table: "_webhook",
    status: res.ok ? "completed" : "failed",
    error_details: { deleted: channelId, status: res.status },
    completed_at: new Date().toISOString(),
  });

  return NextResponse.json({ ok: res.ok, deleted: channelId });
}
