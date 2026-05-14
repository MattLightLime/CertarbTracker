import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { getGotoAccessToken } from "@/lib/goto/auth";
import { getGotoUserInfo, listGotoUserKeys } from "@/lib/goto/calls";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/debug/goto-messaging-sub-test
 *
 * The #4 test: can we subscribe to GoTo *messaging* events at all, or does it
 * 403 per-line like the messaging read API did?
 *
 * Reuses the most recent webhook channel from data_sync_log (channels are
 * generic webhook-URL holders — a call channel can carry a messaging
 * subscription too). Then fires a spread of plausible messaging-subscription
 * requests and returns every response verbatim.
 *
 * Outcomes:
 *   - Any 2xx → SMS webhooks are viable; we wire it into the refresh cron.
 *   - 403 "Forbidden access to phone number" → same ownership wall as the
 *     read API; SMS-into-the-app is a dead end on this credential.
 *   - 404 everywhere → messaging subscriptions live at a path we haven't found.
 */
export async function GET() {
  const auth = createSupabaseServer();
  const {
    data: { user },
  } = await auth.auth.getUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const supabase = createSupabaseAdmin();

  // Most recent webhook channel we registered (call setup or re-register).
  const { data: channelRow } = await supabase
    .from("data_sync_log")
    .select("error_details, completed_at")
    .eq("sync_type", "goto_webhook_channel")
    .eq("status", "completed")
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  const channelId = (channelRow?.error_details as { channelId?: string } | null)?.channelId ?? null;
  if (!channelId) {
    return NextResponse.json(
      { error: "no webhook channel registered — run the GoTo webhook setup first" },
      { status: 400 },
    );
  }

  const tokens = await getGotoAccessToken(supabase);
  const info = await getGotoUserInfo(tokens);
  const accountKey = (info.accountKey ?? "").trim();
  const userKeys = await listGotoUserKeys(tokens, accountKey).catch(() => [] as string[]);

  const headers = {
    Authorization: `Bearer ${tokens.access_token}`,
    Accept: "application/json",
    "Content-Type": "application/json",
  };

  const attempts: Array<{
    label: string;
    method: string;
    url: string;
    requestBody?: unknown;
    status: number;
    body: string;
  }> = [];

  const probe = async (
    label: string,
    method: "GET" | "POST",
    url: string,
    requestBody?: unknown,
  ) => {
    const res = await fetch(url, {
      method,
      headers,
      body: requestBody ? JSON.stringify(requestBody) : undefined,
    });
    const text = await res.text();
    attempts.push({
      label,
      method,
      url,
      requestBody,
      status: res.status,
      body: text.slice(0, 500),
    });
  };

  // 1. Existence probes — GET each candidate subscriptions endpoint. A 405
  //    means "exists, wrong method"; 404 means the path is wrong.
  await probe("exists? messaging/v1/subscriptions", "GET", "https://api.goto.com/messaging/v1/subscriptions");
  await probe("exists? messaging-events/v1/subscriptions", "GET", "https://api.goto.com/messaging-events/v1/subscriptions");
  await probe("exists? messaging-history/v1/subscriptions", "GET", "https://api.goto.com/messaging-history/v1/subscriptions");

  // 2. Create-subscription attempts. Body shapes mirror the call-history
  //    subscription ({ channelId, accountKey, userKeys }), plus the
  //    "Webhook." channelId prefix variant the call-events API needed.
  const channelVariants = [channelId, `Webhook.${channelId}`];
  const bodyShapes = (cid: string): Array<{ label: string; body: unknown }> => [
    { label: "channelId+accountKey", body: { channelId: cid, accountKey } },
    { label: "channelId+accountKey+userKeys", body: { channelId: cid, accountKey, userKeys } },
    { label: "channelId+accountKey+events", body: { channelId: cid, accountKey, events: ["MESSAGE_RECEIVED", "MESSAGE_SENT"] } },
  ];

  for (const cid of channelVariants) {
    for (const shape of bodyShapes(cid)) {
      await probe(
        `POST messaging/v1/subscriptions [${shape.label}, cid=${cid === channelId ? "raw" : "Webhook."}]`,
        "POST",
        "https://api.goto.com/messaging/v1/subscriptions",
        shape.body,
      );
    }
  }

  // 3. messaging-events variant (mirrors call-events-report naming).
  await probe(
    "POST messaging-events/v1/subscriptions [channelId+accountKey]",
    "POST",
    "https://api.goto.com/messaging-events/v1/subscriptions",
    { channelId, accountKey },
  );

  // 4. Channel-scoped subscription path.
  await probe(
    "POST notification-channel/v1/channels/{id}/subscriptions [type=messaging]",
    "POST",
    `https://api.goto.com/notification-channel/v1/channels/${encodeURIComponent(channelId)}/subscriptions`,
    { type: "messaging", accountKey },
  );

  // Quick verdict.
  const any2xx = attempts.some((a) => a.status >= 200 && a.status < 300);
  const anyForbidden = attempts.some((a) => a.status === 403);
  const verdict = any2xx
    ? "VIABLE — at least one messaging-subscription request succeeded; wire it into the refresh cron."
    : anyForbidden
      ? "DEAD END — 403 like the read API; messaging is ownership-gated on this credential."
      : "INCONCLUSIVE — no 2xx and no 403; likely the subscription path is something we haven't tried.";

  return NextResponse.json({
    channelId,
    accountKey_used: accountKey ? `${accountKey.slice(0, 6)}…(len ${accountKey.length})` : "(none)",
    user_count: userKeys.length,
    verdict,
    attempts,
  });
}
