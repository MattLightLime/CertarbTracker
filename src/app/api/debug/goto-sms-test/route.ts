import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { normalizePhone } from "@/lib/utils/phone";
import { getGotoAccessToken } from "@/lib/goto/auth";
import { getGotoUserInfo } from "@/lib/goto/calls";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/debug/goto-sms-test
 *
 * Diagnostic: probes several GoTo messaging endpoints + multiple owner
 * numbers to see what (if anything) returns 2xx. Returns every response
 * verbatim. First confirmed 2xx tells us:
 *   - which endpoint to use
 *   - whether the OAuth token has messaging scope
 *   - whether any of our GoTo lines are SMS-enabled
 *
 * Query overrides:
 *   ?owner=+1...    — force a specific owner phone
 *   ?contact=...    — force a specific contact phone (used for /messages)
 *
 * The OMIT test fired BEFORE this returned the SAME 400 as the format tests,
 * which means GoTo isn't actually rejecting our value — something else is
 * wrong. This endpoint widens the net.
 */
export async function GET(req: Request) {
  const auth = createSupabaseServer();
  const {
    data: { user },
  } = await auth.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const url = new URL(req.url);
  const overrideOwner = url.searchParams.get("owner");
  const overrideContact = url.searchParams.get("contact");

  const admin = createSupabaseAdmin();

  // Collect ALL owner phones — testing each separately reveals if some are
  // SMS-enabled and others aren't.
  let owners: string[] = [];
  if (overrideOwner) {
    owners = [overrideOwner];
  } else {
    const { data: tn } = await admin
      .from("tracking_numbers")
      .select("phone_normalized, source_system");
    for (const t of tn ?? []) {
      const sys = (t.source_system as string | null)?.toLowerCase() ?? null;
      if (sys && sys !== "goto") continue;
      if (t.phone_normalized) owners.push(`+1${t.phone_normalized}`);
    }
    const { data: ls } = await admin
      .from("lead_sources")
      .select("goto_number")
      .not("goto_number", "is", null);
    for (const s of ls ?? []) {
      const n = normalizePhone(s.goto_number ?? null);
      if (n) {
        const formatted = `+1${n}`;
        if (!owners.includes(formatted)) owners.push(formatted);
      }
    }
  }

  if (owners.length === 0) {
    return NextResponse.json({ error: "no owner phones available" }, { status: 400 });
  }

  // Contact phone for /messages tests.
  let contactNorm: string | null = overrideContact ? normalizePhone(overrideContact) : null;
  if (!contactNorm) {
    const { data: leads } = await admin
      .from("leads")
      .select("phone_normalized")
      .not("phone_normalized", "is", null)
      .order("last_contact_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    contactNorm = (leads?.phone_normalized as string | null) ?? null;
  }

  const tokens = await getGotoAccessToken(admin);
  const info = await getGotoUserInfo(tokens);
  const accountKey = (info.accountKey ?? "").trim();

  const until = new Date();
  const since = new Date(until.getTime() - 30 * 86_400_000);

  type Attempt = {
    label: string;
    request_url: string;
    status: number;
    body: string;
  };
  const attempts: Attempt[] = [];

  const tryUrl = async (label: string, url: URL) => {
    const res = await fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        Accept: "application/json",
      },
    });
    const body = (await res.text()).slice(0, 600);
    attempts.push({ label, request_url: url.toString(), status: res.status, body });
  };

  // ── Discovery endpoints — no contact required.
  // These let us tell apart (a) wrong path (404) vs (b) wrong scope (403) vs
  // (c) need parameters (400 with a clearer message).
  for (const path of [
    "/messaging/v1/conversations",
    "/messaging/v1/threads",
    "/messaging/v1/numbers",
    "/messaging/v1/phone-numbers",
    "/messaging/v1/inbox",
    "/messaging/v1/sms",
  ]) {
    const u = new URL(`https://api.goto.com${path}`);
    u.searchParams.set("accountKey", accountKey);
    await tryUrl(`GET ${path} (accountKey only)`, u);
  }

  // ── /messages with each owner one at a time + the chosen contact.
  // If exactly ONE owner returns 2xx, we know which line is messaging-capable.
  if (contactNorm) {
    const contactE164 = `+1${contactNorm}`;
    for (const owner of owners) {
      const u = new URL("https://api.goto.com/messaging/v1/messages");
      u.searchParams.set("accountKey", accountKey);
      u.searchParams.set("ownerPhoneNumber", owner);
      u.searchParams.append("contactPhoneNumbers", contactE164);
      u.searchParams.set("startTime", since.toISOString());
      u.searchParams.set("endTime", until.toISOString());
      u.searchParams.set("pageSize", "10");
      await tryUrl(`GET /messages owner=${owner}`, u);
    }
  }

  // ── /conversations scoped to each owner — common pattern for "show me
  // my threads on this line" before drilling into specific contact history.
  for (const owner of owners) {
    const u = new URL("https://api.goto.com/messaging/v1/conversations");
    u.searchParams.set("accountKey", accountKey);
    u.searchParams.set("ownerPhoneNumber", owner);
    await tryUrl(`GET /conversations owner=${owner}`, u);
  }

  // Decode the JWT access token to see what scopes are actually baked in.
  // Scopes set on the OAuth client AFTER a refresh token was minted don't
  // propagate to that token — you have to re-consent to get the new scopes.
  const tokenDecoded = decodeJwtPayload(tokens.access_token);

  return NextResponse.json({
    ok: true,
    accountKey_used: accountKey ? `${accountKey.slice(0, 6)}…(len ${accountKey.length})` : "(none)",
    token_hint: tokens.access_token ? `len ${tokens.access_token.length}` : "(none)",
    token_scopes:
      tokenDecoded?.sc ??
      tokenDecoded?.scope ??
      tokenDecoded?.scp ??
      tokenDecoded?.scopes ??
      null,
    token_subject: tokenDecoded?.sub ?? null,
    token_issued_at: tokenDecoded?.iat
      ? new Date(Number(tokenDecoded.iat) * 1000).toISOString()
      : null,
    token_payload_keys: tokenDecoded ? Object.keys(tokenDecoded) : null,
    owners,
    contact_normalized: contactNorm,
    attempts,
  });
}

function decodeJwtPayload(token: string | undefined): Record<string, unknown> | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    // base64url -> JSON
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const json = Buffer.from(padded, "base64").toString("utf8");
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}
