import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { getGotoAccessToken } from "@/lib/goto/auth";
import { getGotoUserInfo } from "@/lib/goto/calls";
import { normalizePhone } from "@/lib/utils/phone";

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

  // Owner phone numbers — the messaging subscription endpoint needs one per
  // request (the first probe's 400 named ownerPhoneNumber). Pulled the same
  // way the SMS sync does: tracking_numbers (goto/null) + lead_sources.
  const ownerSet = new Set<string>();
  const { data: tn } = await supabase
    .from("tracking_numbers")
    .select("phone_normalized, source_system");
  for (const t of tn ?? []) {
    const sys = (t.source_system as string | null)?.toLowerCase() ?? null;
    if (sys && sys !== "goto") continue;
    if (t.phone_normalized) ownerSet.add(`+1${t.phone_normalized}`);
  }
  const { data: ls } = await supabase
    .from("lead_sources")
    .select("goto_number")
    .not("goto_number", "is", null);
  for (const s of ls ?? []) {
    const n = normalizePhone(s.goto_number ?? null);
    if (n) ownerSet.add(`+1${n}`);
  }
  const ownerPhones = [...ownerSet];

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

  if (ownerPhones.length === 0) {
    return NextResponse.json(
      { error: "no GoTo owner phones found in tracking_numbers / lead_sources" },
      { status: 400 },
    );
  }

  const testOwners = ownerPhones.slice(0, 2);

  // Prior runs established: ownerPhoneNumber is accepted, but messaging/v1
  // rejects our channelId (raw AND "Webhook."-prefixed) as "Invalid ChannelId"
  // — that channel came from the call-setup notification-channel API, and
  // messaging doesn't recognize it. Still NOT a 403, so this is a wrong-
  // channel-reference problem, not the ownership wall.
  //
  // This run hunts for the channel messaging WILL accept:
  //   1. List existing notification channels — see ids + types.
  //   2. Probe a messaging-namespaced channel API.
  //   3. Create a FRESH channel and immediately try the subscription with it.

  // ── 1. What channels exist + what shape are their ids?
  await probe("GET notification-channel/v1/channels (list)", "GET", "https://api.goto.com/notification-channel/v1/channels");

  // ── 2. Does messaging have its own channel API?
  await probe("GET messaging/v1/channels", "GET", "https://api.goto.com/messaging/v1/channels");
  await probe("GET messaging/v1/notification-channels", "GET", "https://api.goto.com/messaging/v1/notification-channels");

  // ── 3. Create a fresh notification channel, then test the subscription
  //       against THAT id immediately (rules out a stale/wrong-type channel).
  let freshChannelId: string | null = null;
  const createRes = await fetch("https://api.goto.com/notification-channel/v1/channels", {
    method: "POST",
    headers,
    body: JSON.stringify({
      channelType: "Webhook",
      channelData: { webhookUrl: "https://certarb-web-tracking.vercel.app/api/webhooks/goto" },
    }),
  });
  const createText = await createRes.text();
  attempts.push({
    label: "POST notification-channel/v1/channels (fresh channel)",
    method: "POST",
    url: "https://api.goto.com/notification-channel/v1/channels",
    status: createRes.status,
    body: createText.slice(0, 500),
  });
  try {
    const parsed = JSON.parse(createText) as { channelId?: string; id?: string };
    freshChannelId = parsed.channelId ?? parsed.id ?? null;
  } catch {
    /* leave null */
  }

  // ── 4. Subscription attempts. Try the fresh channel id + the stored one,
  //       each raw and "Webhook."-prefixed, against the first owner line.
  const owner = testOwners[0];
  const channelCandidates: Array<{ label: string; cid: string }> = [];
  if (freshChannelId) {
    channelCandidates.push({ label: "fresh raw", cid: freshChannelId });
    channelCandidates.push({ label: "fresh Webhook.", cid: `Webhook.${freshChannelId}` });
  }
  channelCandidates.push({ label: "stored raw", cid: channelId });

  for (const cand of channelCandidates) {
    await probe(
      `POST messaging/v1/subscriptions [${cand.label} channelId + ownerPhoneNumber=${owner}]`,
      "POST",
      "https://api.goto.com/messaging/v1/subscriptions",
      { channelId: cand.cid, ownerPhoneNumber: owner },
    );
  }

  // Verdict — only the messaging/v1/subscriptions POSTs count.
  const subPosts = attempts.filter(
    (a) => a.method === "POST" && a.url === "https://api.goto.com/messaging/v1/subscriptions",
  );
  const anyPost2xx = subPosts.some((a) => a.status >= 200 && a.status < 300);
  const anyPost403 = subPosts.some((a) => a.status === 403);
  const anyInvalidChannel = subPosts.some((a) => a.body.includes("Invalid ChannelId"));
  const verdict = anyPost2xx
    ? "VIABLE — a messaging subscription POST succeeded. Wire the working shape into the refresh cron."
    : anyPost403
      ? "DEAD END — 403 like the read API; messaging is ownership-gated on this credential."
      : anyInvalidChannel
        ? "CHANNEL MISMATCH — messaging won't accept our notification channel even fresh. Check the channel-list output for the id format messaging expects."
        : "INCONCLUSIVE — see attempts.";

  return NextResponse.json({
    storedChannelId: channelId,
    freshChannelId,
    accountKey_used: accountKey ? `${accountKey.slice(0, 6)}…(len ${accountKey.length})` : "(none)",
    owner_phones_tested: testOwners,
    owner_phones_total: ownerPhones.length,
    verdict,
    attempts,
  });
}
