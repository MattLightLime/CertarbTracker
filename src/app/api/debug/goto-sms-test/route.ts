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
 * Diagnostic: takes the first owner number we have on file and the first
 * known contact phone, then fires GET /messaging/v1/messages with the
 * contact encoded in several different formats. Returns every response
 * verbatim so we can see which (if any) GoTo accepts.
 *
 * Query overrides (all optional):
 *   ?owner=+16291234567   — override the owner phone (uses raw input as-is)
 *   ?contact=6155551234   — override the contact phone (normalized internally
 *                            then re-formatted per attempt)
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

  // Discover an owner phone if not overridden.
  let ownerRaw: string | null = overrideOwner;
  if (!ownerRaw) {
    const { data: tn } = await admin
      .from("tracking_numbers")
      .select("phone_normalized, source_system")
      .limit(50);
    for (const t of tn ?? []) {
      const sys = (t.source_system as string | null)?.toLowerCase() ?? null;
      if (sys && sys !== "goto") continue;
      if (t.phone_normalized) {
        ownerRaw = `+1${t.phone_normalized}`;
        break;
      }
    }
    if (!ownerRaw) {
      const { data: ls } = await admin
        .from("lead_sources")
        .select("goto_number")
        .not("goto_number", "is", null)
        .limit(1)
        .maybeSingle();
      const n = normalizePhone(ls?.goto_number ?? null);
      if (n) ownerRaw = `+1${n}`;
    }
  }

  if (!ownerRaw) {
    return NextResponse.json({ error: "no owner phone available" }, { status: 400 });
  }

  // Discover a contact phone if not overridden.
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

  if (!contactNorm) {
    return NextResponse.json({ error: "no contact phone available" }, { status: 400 });
  }

  // Auth + accountKey discovery.
  const tokens = await getGotoAccessToken(admin);
  const info = await getGotoUserInfo(tokens);
  const accountKey = (info.accountKey ?? "").trim();

  // Time window: last 30 days (broad to maximize chance of hitting messages).
  const until = new Date();
  const since = new Date(until.getTime() - 30 * 86_400_000);

  // Different contact phone formats to try.
  const formats: Array<{ label: string; value: string }> = [
    { label: "E.164 with plus",       value: `+1${contactNorm}` },
    { label: "11-digit, no plus",     value: `1${contactNorm}` },
    { label: "10-digit, bare",        value: contactNorm },
    { label: "with-dashes",           value: `${contactNorm.slice(0, 3)}-${contactNorm.slice(3, 6)}-${contactNorm.slice(6)}` },
    { label: "with-plus-and-spaces",  value: `+1 ${contactNorm.slice(0, 3)} ${contactNorm.slice(3, 6)} ${contactNorm.slice(6)}` },
  ];

  const attempts: Array<{
    label: string;
    contact_value: string;
    request_url: string;
    status: number;
    body: string;
  }> = [];

  for (const f of formats) {
    const u = new URL("https://api.goto.com/messaging/v1/messages");
    u.searchParams.set("accountKey", accountKey);
    u.searchParams.set("ownerPhoneNumber", ownerRaw);
    u.searchParams.append("contactPhoneNumbers", f.value);
    u.searchParams.set("startTime", since.toISOString());
    u.searchParams.set("endTime", until.toISOString());
    u.searchParams.set("pageSize", "10");

    const res = await fetch(u.toString(), {
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        Accept: "application/json",
      },
    });
    const body = (await res.text()).slice(0, 800);
    attempts.push({
      label: f.label,
      contact_value: f.value,
      request_url: u.toString(),
      status: res.status,
      body,
    });
  }

  // Also try with NO contactPhoneNumbers at all, to see what the API says
  // about "required" semantics when only owner is present.
  {
    const u = new URL("https://api.goto.com/messaging/v1/messages");
    u.searchParams.set("accountKey", accountKey);
    u.searchParams.set("ownerPhoneNumber", ownerRaw);
    u.searchParams.set("startTime", since.toISOString());
    u.searchParams.set("endTime", until.toISOString());
    u.searchParams.set("pageSize", "10");
    const res = await fetch(u.toString(), {
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        Accept: "application/json",
      },
    });
    const body = (await res.text()).slice(0, 800);
    attempts.push({
      label: "OMIT contactPhoneNumbers",
      contact_value: "",
      request_url: u.toString(),
      status: res.status,
      body,
    });
  }

  return NextResponse.json({
    ok: true,
    accountKey_used: accountKey ? `${accountKey.slice(0, 6)}…(len ${accountKey.length})` : "(none)",
    owner: ownerRaw,
    contact_normalized: contactNorm,
    attempts,
  });
}
