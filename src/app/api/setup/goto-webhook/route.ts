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

// GoTo's notification API has lived under several paths over the years and
// the "right" one depends on whether the OAuth client is a user client or a
// service client. Try POST then PUT against each plausible URL.
const CHANNEL_CREATE_CANDIDATES = [
  "https://api.goto.com/notification-channel/v1/channels",
  "https://api.goto.com/notification-channels/v1/channels",
  "https://api.goto.com/v1/notification-channels",
  "https://api.goto.com/notifications/v1/channels",
  "https://api.goto.com/call-events/v1/notification-channels",
  "https://api.goto.com/call-history/v1/notification-channels",
];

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

  // We need at least one user to anchor scoped subscription paths.
  const userKeys = await listGotoUserKeys(tokens, accountKey);
  const firstUserKey = userKeys[0] ?? "";

  // Path A: try to create an account/user-scoped notification channel.
  // Path B: skip channels entirely and POST a direct subscription with
  //         the webhookUrl embedded — older API style.
  // Try A first; fall back to B if all A attempts fail.
  const bodyShapes = [
    { channelType: "Webhook", channelData: { webhookUrl } },
    { channelType: "Webhook", webhookChannelData: { webhookUrl } },
    { type: "Webhook", url: webhookUrl },
    { webhookUrl },
    { name: "Certarb Lead Tracker", channelType: "Webhook", channelData: { webhookUrl } },
  ];

  const allCandidates = [
    ...CHANNEL_CREATE_CANDIDATES,
    `https://api.goto.com/notification-channel/v1/users/${firstUserKey}/channels`,
    `https://api.goto.com/notification-channel/v1/accounts/${accountKey}/channels`,
    `https://api.goto.com/notification-channel/v1/me/channels`,
    `https://api.goto.com/call-events/v1/notifications/${firstUserKey}/channels`,
  ].filter(Boolean);

  const channelAttempts: Array<{ url: string; method: string; status: number; body: string; allow?: string }> = [];
  let channelId: string | null = null;
  let workingChannelUrl: string | null = null;
  let directSubscriptionMode = false;

  // First pass: GET each base URL to discover what's there + capture Allow
  // headers from 405s to see what method the URL DOES accept.
  for (const url of allCandidates) {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        Accept: "application/json",
      },
    });
    const text = await res.text();
    const allow = res.headers.get("allow") ?? res.headers.get("Allow") ?? undefined;
    channelAttempts.push({ url, method: "GET (probe)", status: res.status, body: text.slice(0, 250), allow });
  }

  // Add channelType-suffixed sub-resource paths (some APIs route /channels/{type}).
  const subTypeCandidates = allCandidates
    .map((u) => `${u}/Webhook`)
    .concat(allCandidates.map((u) => u.replace("/channels", "/Webhook")));
  const fullCandidates = [...allCandidates, ...subTypeCandidates];

  outer: for (const url of fullCandidates) {
    for (const body of bodyShapes) {
      for (const method of ["POST", "PUT"] as const) {
        const res = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${tokens.access_token}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });
        const text = await res.text();
        const allow = res.headers.get("allow") ?? res.headers.get("Allow") ?? undefined;
        channelAttempts.push({ url, method, status: res.status, body: text.slice(0, 250), allow });
        if (!res.ok) continue;
        try {
          const parsed = JSON.parse(text) as { channelId?: string; id?: string };
          const id = parsed.channelId ?? parsed.id ?? null;
          if (id) {
            channelId = id;
            workingChannelUrl = url;
            break outer;
          }
        } catch {
          // not JSON — try next
        }
      }
    }
  }

  // Fallback: direct subscription with webhookUrl in body — no separate channel.
  if (!channelId) {
    const directCandidates = (uk: string) => [
      {
        url: `https://api.goto.com/call-events/v1/notifications/${uk}`,
        body: { webhookUrl, events: ["call.started", "call.ended", "call.answered"] },
      },
      {
        url: `https://api.goto.com/call-events/v1/notifications/${uk}/calls`,
        body: { webhookUrl },
      },
      {
        url: `https://api.goto.com/call-history/v1/notifications/${uk}`,
        body: { webhookUrl },
      },
      {
        url: `https://api.goto.com/call-events/v1/users/${uk}/notifications`,
        body: { webhookUrl },
      },
    ];

    let directHits = 0;
    for (const uk of userKeys.slice(0, 1)) {
      for (const c of directCandidates(uk)) {
        const res = await fetch(c.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${tokens.access_token}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(c.body),
        });
        const text = await res.text();
        channelAttempts.push({
          url: c.url,
          method: "POST (direct)",
          status: res.status,
          body: text.slice(0, 250),
        });
        if (res.ok) {
          directSubscriptionMode = true;
          workingChannelUrl = c.url;
          directHits += 1;
          break;
        }
      }
      if (directSubscriptionMode) break;
    }
  }

  if (!channelId && !directSubscriptionMode) {
    return NextResponse.json(
      {
        ok: false,
        step: "create_channel",
        webhookUrl,
        message:
          "Neither channel creation nor direct subscription succeeded. GoTo's notification API may require a different OAuth client type (admin) or scope. See attempts.",
        attempts: channelAttempts.slice(0, 80),
      },
      { status: 500 },
    );
  }

  // If we landed in direct-subscription mode, treat workingChannelUrl as the
  // discovered subscription path and skip the per-user subscription loop below
  // (we already subscribed user 0; fan out to the rest).
  if (directSubscriptionMode && workingChannelUrl) {
    const subResults: Array<{ userKey: string; status: number; ok: boolean; body: string }> = [];
    // Replace user-key placeholder for each user.
    const baseUrl = workingChannelUrl;
    const placeholderKey = userKeys[0];
    for (const uk of userKeys) {
      const url = baseUrl.replace(placeholderKey, uk);
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokens.access_token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ webhookUrl }),
      });
      const text = await res.text();
      subResults.push({ userKey: uk, status: res.status, ok: res.ok, body: text.slice(0, 200) });
    }
    const successful = subResults.filter((r) => r.ok).length;

    await supabase.from("data_sync_log").insert({
      sync_type: "goto_webhook_channel",
      source_table: "_webhook",
      status: successful > 0 ? "completed" : "partial",
      error_details: {
        mode: "direct_subscription",
        webhookUrl,
        subscriptionUrl: workingChannelUrl,
        userKeys,
        subscriptions: subResults,
        successful_subscriptions: successful,
      },
      completed_at: new Date().toISOString(),
    });

    return NextResponse.json({
      ok: true,
      mode: "direct_subscription",
      channelUrl: workingChannelUrl,
      webhookUrl,
      user_count: userKeys.length,
      successful_subscriptions: successful,
      subscriptions: subResults,
    });
  }

  // Step 2: subscribe each user's call events to this channel.
  // We confirmed /call-events/v1/subscriptions accepts POST and returns 207
  // Multi-Status, but the empty `{}` response suggests our body shape wasn't
  // recognized as a batch. Try array-rooted bodies and other batch shapes.
  const subscriptions: Array<{ userKey: string; status: number; ok: boolean; body: string }> = [];

  // Confirmed from previous probe:
  //   /call-events/v1/subscriptions only accepts WebSocket channels (not us)
  //   /call-history/v1/subscriptions exists, returns 400 MALFORMED_REQUEST
  //   PUT /notification-channel/v1/channels/{channelId}/subscriptions exists,
  //     returns 400 MALFORMED_REQUEST
  // Focus on those two with various body shapes.
  const subscriptionCandidates = (uk: string): Array<{ url: string; body: unknown; method?: "POST" | "PUT" }> => [
    // /call-history/v1/subscriptions — POST with various shapes
    {
      url: `https://api.goto.com/call-history/v1/subscriptions`,
      body: { channelId, principalId: uk },
    },
    {
      url: `https://api.goto.com/call-history/v1/subscriptions`,
      body: { channelId, userKey: uk },
    },
    {
      url: `https://api.goto.com/call-history/v1/subscriptions`,
      body: { channelId, accountKey, userKey: uk },
    },
    {
      url: `https://api.goto.com/call-history/v1/subscriptions`,
      body: { channelId, accountKey },
    },
    {
      url: `https://api.goto.com/call-history/v1/subscriptions`,
      body: { channelId, filter: { users: [uk] } },
    },
    {
      url: `https://api.goto.com/call-history/v1/subscriptions`,
      body: { channelId, scope: { userKey: uk } },
    },
    {
      url: `https://api.goto.com/call-history/v1/subscriptions`,
      body: { channelId, resource: { type: "user", id: uk } },
    },
    {
      url: `https://api.goto.com/call-history/v1/subscriptions`,
      body: { channelId, resourceType: "User", resourceId: uk },
    },
    // PUT /notification-channel/v1/channels/{channelId}/subscriptions
    {
      method: "PUT",
      url: `https://api.goto.com/notification-channel/v1/channels/${channelId}/subscriptions`,
      body: { subscriptions: [{ resourceType: "User", resourceId: uk, eventType: "CallHistory" }] },
    },
    {
      method: "PUT",
      url: `https://api.goto.com/notification-channel/v1/channels/${channelId}/subscriptions`,
      body: [{ resourceType: "User", resourceId: uk, eventType: "CallHistory" }],
    },
    {
      method: "PUT",
      url: `https://api.goto.com/notification-channel/v1/channels/${channelId}/subscriptions`,
      body: [{ resourceType: "User", resourceId: uk }],
    },
    {
      method: "PUT",
      url: `https://api.goto.com/notification-channel/v1/channels/${channelId}/subscriptions`,
      body: { resources: [{ type: "User", id: uk }] },
    },
    {
      method: "PUT",
      url: `https://api.goto.com/notification-channel/v1/channels/${channelId}/subscriptions`,
      body: { userKeys: [uk] },
    },
    {
      method: "PUT",
      url: `https://api.goto.com/notification-channel/v1/channels/${channelId}/subscriptions`,
      body: { filter: { userKeys: [uk] } },
    },
  ];

  // Only iterate the FIRST user across ALL candidates+methods to find the right
  // path. Once one works AND a follow-up GET confirms a real subscription
  // exists, fan out to remaining users.
  const firstUk = userKeys[0];
  let workingSubscriptionUrl: string | null = null;
  let workingMethod: "POST" | "PUT" = "POST";
  let workingBody: unknown = {};
  if (firstUk) {
    for (const c of subscriptionCandidates(firstUk)) {
      const methods: Array<"POST" | "PUT"> = c.method ? [c.method] : ["POST", "PUT"];
      for (const method of methods) {
        const res = await fetch(c.url, {
          method,
          headers: {
            Authorization: `Bearer ${tokens.access_token}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(c.body),
        });
        const body = await res.text();
        // 207 with empty body = silent noop. Treat as failure.
        const isRealSuccess =
          res.ok &&
          res.status !== 207 ||
          (res.status === 207 && body.length > 5 && body !== "{}\n" && body !== "{}");
        subscriptions.push({
          userKey: firstUk,
          status: res.status,
          ok: !!isRealSuccess,
          body: `${method} ${c.url.replace("https://api.goto.com", "")} → ${body.slice(0, 200)}`,
        });
        if (isRealSuccess) {
          workingSubscriptionUrl = c.url;
          workingMethod = method;
          workingBody = c.body;
          break;
        }
      }
      if (workingSubscriptionUrl) break;
    }
  }

  // Verification: list subscriptions tied to our channel via every plausible
  // listing endpoint. If none find ours, the "success" was a silent noop.
  let subscriptionsListedCount = 0;
  if (workingSubscriptionUrl) {
    const verifyEndpoints = [
      `https://api.goto.com/call-history/v1/subscriptions`,
      `https://api.goto.com/notification-channel/v1/channels/${channelId}/subscriptions`,
      `https://api.goto.com/call-events/v1/subscriptions`,
    ];
    for (const verifyUrl of verifyEndpoints) {
      try {
        const verifyRes = await fetch(verifyUrl, {
          method: "GET",
          headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: "application/json" },
        });
        const verifyText = await verifyRes.text();
        let count = 0;
        try {
          const data = JSON.parse(verifyText);
          const items = Array.isArray(data) ? data : data.items ?? data.subscriptions ?? data.results ?? [];
          if (Array.isArray(items)) {
            count = items.filter(
              (i: { channelId?: string }) =>
                !i?.channelId || i.channelId === channelId,
            ).length;
          }
        } catch {
          /* not JSON */
        }
        subscriptions.push({
          userKey: "_verify",
          status: verifyRes.status,
          ok: count > 0,
          body: `GET ${verifyUrl.replace("https://api.goto.com", "")} → ${verifyText.slice(0, 200)}`,
        });
        if (count > 0) subscriptionsListedCount = Math.max(subscriptionsListedCount, count);
      } catch {
        /* swallow */
      }
    }

    if (subscriptionsListedCount === 0) workingSubscriptionUrl = null;
  }

  // Fan out to remaining users using the discovered path
  if (workingSubscriptionUrl) {
    for (const uk of userKeys.slice(1)) {
      const url = workingSubscriptionUrl.replace(firstUk, uk);
      // Deep-clone body and substitute firstUk → uk in any string field/array.
      const cloned = JSON.parse(JSON.stringify(workingBody));
      const substitute = (v: unknown): unknown => {
        if (typeof v === "string") return v === firstUk ? uk : v;
        if (Array.isArray(v)) return v.map(substitute);
        if (v && typeof v === "object") {
          const out: Record<string, unknown> = {};
          for (const [k, vv] of Object.entries(v as Record<string, unknown>)) {
            out[k] = substitute(vv);
          }
          return out;
        }
        return v;
      };
      const body = substitute(cloned);
      const res = await fetch(url, {
        method: workingMethod,
        headers: {
          Authorization: `Bearer ${tokens.access_token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      subscriptions.push({ userKey: uk, status: res.status, ok: res.ok, body: text.slice(0, 200) });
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
      channelUrl: workingChannelUrl,
      subscriptionUrl: workingSubscriptionUrl,
      subscriptionMethod: workingMethod,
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
    channelUrl: workingChannelUrl,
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
