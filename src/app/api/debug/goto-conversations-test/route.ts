import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { getGotoAccessToken } from "@/lib/goto/auth";
import { normalizePhone } from "@/lib/utils/phone";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/debug/goto-conversations-test
 *
 * Doc-faithful replay of GoTo's messaging API examples:
 *   GET /messaging/v1/conversations?ownerPhoneNumber=X&pageSize=50
 *   GET /messaging/v1/messages?ownerPhoneNumber=X&contactPhoneNumber=Y
 *
 * Two things prior probes got wrong vs. the official docs:
 *   1. /messages takes `contactPhoneNumber` (SINGULAR) — we sent the plural
 *      `contactPhoneNumbers`, which is why it 400'd.
 *   2. The docs pass NO accountKey — only ownerPhoneNumber (+ pageSize). Our
 *      /conversations probe that 403'd DID include accountKey. Ruling out
 *      whether that extra param poisoned the request.
 *
 * This probe sends EXACTLY what the docs show, nothing extra. For each owner
 * line: GET /conversations. If any 200s, drill into the first conversation
 * with GET /messages (singular contactPhoneNumber).
 */
export async function GET() {
  const auth = createSupabaseServer();
  const {
    data: { user },
  } = await auth.auth.getUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const supabase = createSupabaseAdmin();
  const tokens = await getGotoAccessToken(supabase);

  // Owner phones — tracking_numbers (goto/null) + lead_sources, as E.164.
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
  if (ownerPhones.length === 0) {
    return NextResponse.json({ error: "no GoTo owner phones found" }, { status: 400 });
  }

  const headers = {
    Authorization: `Bearer ${tokens.access_token}`,
    Accept: "application/json",
  };

  const attempts: Array<{
    label: string;
    url: string;
    status: number;
    body: string;
  }> = [];

  // ── 1. /conversations per owner — EXACTLY as the docs show. No accountKey.
  let firstWorkingOwner: string | null = null;
  let firstContact: string | null = null;

  for (const owner of ownerPhones) {
    const url = `https://api.goto.com/messaging/v1/conversations?ownerPhoneNumber=${encodeURIComponent(owner)}&pageSize=50`;
    const res = await fetch(url, { headers });
    const text = await res.text();
    attempts.push({
      label: `GET /conversations ownerPhoneNumber=${owner}`,
      url,
      status: res.status,
      body: text.slice(0, 600),
    });
    if (res.ok && !firstWorkingOwner) {
      firstWorkingOwner = owner;
      // Pull a contactPhoneNumber out of the first conversation item.
      try {
        const parsed = JSON.parse(text) as {
          items?: Array<{ contactPhoneNumbers?: string[] }>;
        };
        const c = parsed.items?.[0]?.contactPhoneNumbers?.[0];
        if (c) firstContact = c;
      } catch {
        /* ignore */
      }
    }
  }

  // ── 2. If a /conversations call worked, drill into /messages — note the
  //       SINGULAR contactPhoneNumber param, per the docs.
  if (firstWorkingOwner && firstContact) {
    const url = `https://api.goto.com/messaging/v1/messages?ownerPhoneNumber=${encodeURIComponent(firstWorkingOwner)}&contactPhoneNumber=${encodeURIComponent(firstContact)}`;
    const res = await fetch(url, { headers });
    const text = await res.text();
    attempts.push({
      label: `GET /messages ownerPhoneNumber=${firstWorkingOwner} contactPhoneNumber=${firstContact}`,
      url,
      status: res.status,
      body: text.slice(0, 800),
    });
  }

  const convAttempts = attempts.filter((a) => a.label.startsWith("GET /conversations"));
  const anyConv2xx = convAttempts.some((a) => a.status >= 200 && a.status < 300);
  const anyConv403 = convAttempts.some((a) => a.status === 403);
  const verdict = anyConv2xx
    ? `VIABLE — /conversations returned 2xx for ${convAttempts.filter((a) => a.status < 300).length} of ${convAttempts.length} owner line(s). The doc-faithful request works. Build the sync off /conversations + /messages.`
    : anyConv403
      ? "DEAD END — still 403 Forbidden access to phone number, even without accountKey. The ownership wall is real; this credential can't read these lines' messaging. Re-auth as a user who owns the lines, or escalate to GoTo."
      : "INCONCLUSIVE — no 2xx and no 403; check the attempt bodies.";

  return NextResponse.json({
    owner_phones: ownerPhones,
    verdict,
    attempts,
  });
}
