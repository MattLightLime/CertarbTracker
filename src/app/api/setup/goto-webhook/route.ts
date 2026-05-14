import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { getGotoAccessToken } from "@/lib/goto/auth";
import { setupGotoWebhook } from "@/lib/goto/webhook-setup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/setup/goto-webhook — register a notification channel with GoTo
 * pointing at our /api/webhooks/goto receiver, then subscribe the account's
 * call events to it. Core logic lives in @/lib/goto/webhook-setup so the
 * refresh-goto-webhook cron can re-run the exact same thing.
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

  // Determine our public webhook URL from the inbound request.
  const proto = req.headers.get("x-forwarded-proto") ?? "https";
  const host =
    req.headers.get("x-forwarded-host") ??
    req.headers.get("host") ??
    "certarb-web-tracking.vercel.app";
  const webhookUrl = `${proto}://${host}/api/webhooks/goto`;

  const supabase = createSupabaseAdmin();
  const result = await setupGotoWebhook(supabase, webhookUrl);
  return NextResponse.json(result, { status: result.ok ? 200 : 500 });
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
