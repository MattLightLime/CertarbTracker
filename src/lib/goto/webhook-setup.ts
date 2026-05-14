import type { SupabaseClient } from "@supabase/supabase-js";
import { getGotoAccessToken } from "./auth";
import { getGotoUserInfo, listGotoUserKeys } from "./calls";

/**
 * Registers a GoTo notification channel pointing at our /api/webhooks/goto
 * receiver and subscribes the account's call events to it.
 *
 * GoTo notification channels EXPIRE — there's no permanent registration. This
 * function is therefore safe + intended to be re-run: by the setup route (a
 * human clicking "Re-register") and by the refresh-goto-webhook cron (so the
 * channel never silently dies between manual re-registrations).
 *
 * Extracted from the /api/setup/goto-webhook route so both callers share one
 * implementation. `webhookUrl` is passed in because the cron has no inbound
 * request to derive a host from.
 */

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

export interface SetupGotoWebhookResult {
  ok: boolean;
  step?: string;
  channelId?: string | null;
  channelUrl?: string | null;
  webhookUrl: string;
  mode?: string;
  user_count?: number;
  successful_subscriptions?: number;
  subscriptions?: Array<{ userKey: string; status: number; ok: boolean; body: string }>;
  attempts?: Array<{ url: string; method: string; status: number; body: string; allow?: string }>;
  message?: string;
}

export async function setupGotoWebhook(
  supabase: SupabaseClient,
  webhookUrl: string,
): Promise<SetupGotoWebhookResult> {
  const tokens = await getGotoAccessToken(supabase);
  const info = await getGotoUserInfo(tokens);
  const accountKey = info.accountKey;
  if (!accountKey) {
    return {
      ok: false,
      step: "discover_account",
      webhookUrl,
      message: "no accountKey discovered from GoTo identity",
    };
  }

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
          break;
        }
      }
      if (directSubscriptionMode) break;
    }
  }

  if (!channelId && !directSubscriptionMode) {
    return {
      ok: false,
      step: "create_channel",
      webhookUrl,
      message:
        "Neither channel creation nor direct subscription succeeded. GoTo's notification API may require a different OAuth client type (admin) or scope. See attempts.",
      attempts: channelAttempts.slice(0, 80),
    };
  }

  // If we landed in direct-subscription mode, treat workingChannelUrl as the
  // discovered subscription path and fan out to the remaining users.
  if (directSubscriptionMode && workingChannelUrl) {
    const subResults: Array<{ userKey: string; status: number; ok: boolean; body: string }> = [];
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

    return {
      ok: true,
      mode: "direct_subscription",
      channelUrl: workingChannelUrl,
      webhookUrl,
      user_count: userKeys.length,
      successful_subscriptions: successful,
      subscriptions: subResults,
    };
  }

  // Step 2: subscribe the account's call events to this channel.
  // Per GoTo docs (developer.goto.com/guides/GoToConnect/15_HOW_useCallEventsApi):
  //   POST /call-history/v1/subscriptions
  //   { channelId, accountKey, userKeys: [...] }
  // Pass ALL account users in one array — single POST covers everyone.
  const subscriptions: Array<{ userKey: string; status: number; ok: boolean; body: string }> = [];
  const subscriptionCandidates: Array<{ url: string; body: unknown; method?: "POST" | "PUT" }> = [
    {
      method: "POST",
      url: `https://api.goto.com/call-history/v1/subscriptions`,
      body: { channelId, accountKey, userKeys },
    },
  ];

  const firstUk = userKeys[0];
  let workingSubscriptionUrl: string | null = null;
  let workingMethod: "POST" | "PUT" = "POST";
  if (firstUk) {
    for (const c of subscriptionCandidates) {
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
        // 207 Multi-Status wraps inner statuses per item — treat as failure if
        // any inner item is >= 400.
        let isRealSuccess = res.ok && res.status !== 207;
        if (res.status === 207) {
          try {
            const parsed = JSON.parse(body);
            const items = parsed.accountKeys ?? parsed.items ?? parsed.results ?? [];
            isRealSuccess =
              Array.isArray(items) &&
              items.length > 0 &&
              items.every((it: { status?: number }) => (it?.status ?? 200) < 400);
          } catch {
            isRealSuccess = false;
          }
        }
        subscriptions.push({
          userKey: firstUk,
          status: res.status,
          ok: !!isRealSuccess,
          body: `${method} ${c.url.replace("https://api.goto.com", "")} → ${body.slice(0, 800)}`,
        });
        if (isRealSuccess) {
          workingSubscriptionUrl = c.url;
          workingMethod = method;
          break;
        }
      }
      if (workingSubscriptionUrl) break;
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

  return {
    ok: true,
    channelId,
    channelUrl: workingChannelUrl,
    webhookUrl,
    user_count: userKeys.length,
    successful_subscriptions: successfulSubscriptions.length,
    subscriptions,
  };
}
