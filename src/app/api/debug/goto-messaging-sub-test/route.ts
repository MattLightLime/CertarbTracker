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

  // Confirm the endpoint still exists + reports current subscriptions.
  await probe("GET messaging/v1/subscriptions (existence + current subs)", "GET", "https://api.goto.com/messaging/v1/subscriptions");

  // The real test. Prior runs established: ownerPhoneNumber is accepted (and
  // singular, not a list), but the RAW channelId is rejected "Invalid
  // ChannelId". GoTo's notification API wants the channelId prefixed with
  // "Webhook." so it's resolved as a webhook channel (call-history happens to
  // tolerate the raw id; messaging/v1 evidently doesn't). So this run leads
  // with the prefixed channelId, keeps one raw attempt for contrast.
  //
  // A 2xx = viable per-line; a 403 "Forbidden access to phone number" = same
  // ownership wall as the read API.
  const testOwners = ownerPhones.slice(0, 3);
  const prefixedChannelId = `Webhook.${channelId}`;
  for (const owner of testOwners) {
    await probe(
      `POST [Webhook.channelId + ownerPhoneNumber=${owner}]`,
      "POST",
      "https://api.goto.com/messaging/v1/subscriptions",
      { channelId: prefixedChannelId, ownerPhoneNumber: owner },
    );
    await probe(
      `POST [Webhook.channelId + accountKey + ownerPhoneNumber=${owner}]`,
      "POST",
      "https://api.goto.com/messaging/v1/subscriptions",
      { channelId: prefixedChannelId, accountKey, ownerPhoneNumber: owner },
    );
  }
  // One raw-channelId attempt for contrast — confirms the prefix is the fix.
  await probe(
    `POST [raw channelId + ownerPhoneNumber=${testOwners[0]}] (control)`,
    "POST",
    "https://api.goto.com/messaging/v1/subscriptions",
    { channelId, ownerPhoneNumber: testOwners[0] },
  );

  // Verdict — only POST responses count (the GET 200 just means the endpoint
  // exists). 2xx on a POST = viable; 403 = ownership wall; 400 = still a
  // body-shape problem; else inconclusive.
  const posts = attempts.filter((a) => a.method === "POST");
  const anyPost2xx = posts.some((a) => a.status >= 200 && a.status < 300);
  const anyPost403 = posts.some((a) => a.status === 403);
  const anyPost400 = posts.some((a) => a.status === 400);
  const verdict = anyPost2xx
    ? "VIABLE — a messaging subscription POST succeeded. Wire the working shape into the refresh cron."
    : anyPost403
      ? "DEAD END — 403 like the read API; messaging is ownership-gated on this credential."
      : anyPost400
        ? "STILL 400 — endpoint accepts POST but the body shape is wrong. Check constraintViolations in the attempts."
        : "INCONCLUSIVE — no 2xx, 403, or 400 on any POST.";

  return NextResponse.json({
    channelId,
    accountKey_used: accountKey ? `${accountKey.slice(0, 6)}…(len ${accountKey.length})` : "(none)",
    owner_phones_tested: testOwners,
    owner_phones_total: ownerPhones.length,
    verdict,
    attempts,
  });
}
