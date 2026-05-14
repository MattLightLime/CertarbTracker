import { NextResponse } from "next/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { normalizePhone } from "@/lib/utils/phone";
import { commitMessage, isCallRailSmsPayload, parseCallRailSms } from "@/lib/messages/ingest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/webhooks/callrail
 *
 * CallRail "Call Modified" / "Post Call" webhook receiver.
 *
 *  - Resolves lead_source via the destination/tracking number, looked up
 *    against `lead_sources.callrail_number`.
 *  - Idempotent: keyed on (ingestion_source='callrail_webhook', external_id=call.id).
 *  - Optional shared secret protects the route via `X-CallRail-Secret`.
 *
 * Reference for payload shape:
 *   https://support.callrail.com/hc/en-us/articles/201068086-Use-our-Webhooks
 */
export async function POST(req: Request) {
  const url = new URL(req.url);
  const rawBody = await req.text();
  const supabase = createSupabaseAdmin();

  // Log EVERY inbound POST to data_sync_log before any processing — mirrors
  // the GoTo webhook's raw-logging. Lets us see whether CallRail is delivering
  // at all, and catch secret mismatches / malformed payloads. Logged before
  // the secret check on purpose, so an unauthorized attempt still shows up.
  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => {
    headers[k] = v;
  });
  await supabase.from("data_sync_log").insert({
    sync_type: "callrail_webhook_event",
    source_table: "call_records",
    status: "completed",
    error_details: {
      _raw_body: rawBody.slice(0, 4000),
      _headers: headers,
      _query: Object.fromEntries(url.searchParams),
      _received_at: new Date().toISOString(),
    },
    completed_at: new Date().toISOString(),
  });

  const expected = process.env.CALLRAIL_WEBHOOK_SECRET;
  if (expected) {
    const got = req.headers.get("x-callrail-secret");
    if (got !== expected) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
  }

  // JSON.parse returns `any`, matching the original `req.json()` typing so the
  // downstream `payload.<field>` reads keep working without casts.
  let payload;
  try {
    payload = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    payload = null;
  }
  if (!payload || typeof payload !== "object") {
    return NextResponse.json({ error: "invalid payload" }, { status: 400 });
  }

  // SMS/MMS first: CallRail delivers text webhooks to the same URL with a
  // `message` body field (no `duration` / `recording_url`). Hand off to the
  // shared SMS ingest and skip the call-parsing branch.
  if (isCallRailSmsPayload(payload as Record<string, unknown>)) {
    const parsed = parseCallRailSms(payload as Record<string, unknown>);
    if (parsed) {
      const res = await commitMessage(supabase, "callrail", parsed, payload);
      return res.ok
        ? NextResponse.json({ ok: true, kind: "sms", external_id: parsed.externalId })
        : NextResponse.json({ ok: false, error: res.error }, { status: 500 });
    }
    return NextResponse.json({ ok: true, ignored: "sms-shaped but unparseable" });
  }

  const callId = String(
    payload.id ?? payload.call_id ?? payload.resource_id ?? "",
  );
  if (!callId) {
    return NextResponse.json({ error: "missing call id" }, { status: 400 });
  }

  const trackingRaw =
    payload.tracking_phone_number ??
    payload.business_phone_number ??
    payload.destination_number ??
    null;
  const callerRaw =
    payload.customer_phone_number ?? payload.caller_phone_number ?? null;

  const tracking = normalizePhone(trackingRaw);
  const caller = normalizePhone(callerRaw);

  // Resolve source from the tracking number. Prefer the tracking_numbers
  // join table (1-to-many: many phones can map to one source); fall back
  // to the legacy lead_sources.callrail_number column.
  let lead_source_id: string | null = null;
  if (tracking) {
    const { data: tn } = await supabase
      .from("tracking_numbers")
      .select("lead_source_id")
      .eq("phone_normalized", tracking)
      .maybeSingle();
    if (tn?.lead_source_id) {
      lead_source_id = tn.lead_source_id;
    } else {
      const { data } = await supabase
        .from("lead_sources")
        .select("id")
        .eq("callrail_number", tracking)
        .maybeSingle();
      lead_source_id = data?.id ?? null;
    }
  }

  const callDate =
    payload.start_time ??
    payload.created_at ??
    payload.call_time ??
    new Date().toISOString();
  const duration = Number.parseInt(String(payload.duration ?? "0"), 10) || null;
  const direction = payload.direction ?? "inbound";

  // 1. Upsert call_record
  const { error: crErr } = await supabase.from("call_records").upsert(
    {
      source_system: "callrail",
      external_id: callId,
      caller_phone_raw: callerRaw,
      caller_phone_normalized: caller,
      called_number: tracking,
      call_date: callDate,
      duration_sec: duration,
      direction,
      call_result: payload.answered === false ? "missed" : payload.voicemail ? "voicemail" : "answered",
      recording_url: payload.recording ?? null,
      tracking_number: tracking,
      lead_source_id,
      caller_name: payload.callername ?? payload.customer_name ?? null,
      caller_city: payload.callercity ?? payload.customer_city ?? null,
      caller_state: payload.callerstate ?? payload.customer_state ?? null,
      campaign: payload.campaign ?? null,
      ad_group: payload.ad_group ?? null,
      search_keyword: payload.keywords ?? payload.utm_term ?? null,
    },
    { onConflict: "source_system,external_id" },
  );
  if (crErr) {
    return NextResponse.json({ error: crErr.message }, { status: 500 });
  }

  // 2. Upsert a lead via the dedupe/exclusion RPC. Returns null when the
  //    phone is on the excluded list (call_record stays, lead is skipped).
  if (caller) {
    const callerName: string = payload.callername ?? payload.customer_name ?? "";
    const [first, ...rest] = callerName.trim().split(/\s+/);
    const last = rest.join(" ") || null;

    const { error: leadErr } = await supabase.rpc("upsert_lead_by_phone", {
      p_phone: caller,
      p_phone_raw: callerRaw,
      p_first_name: first || null,
      p_last_name: last,
      p_email: payload.customer_email ?? null,
      p_lead_source_id: lead_source_id,
      p_source_raw: tracking,
      p_market: deriveMarket(payload),
      p_lead_date: callDate,
      p_ingestion_source: "callrail_webhook",
      p_external_id: callId,
      p_raw_data: payload,
      p_city: payload.callercity ?? null,
      p_state: payload.callerstate ?? null,
      p_zip: payload.callerzip ?? null,
      p_call_duration_sec: duration,
    });
    if (leadErr) {
      return NextResponse.json({ error: leadErr.message }, { status: 500 });
    }
  }

  return NextResponse.json({ ok: true, call_id: callId, source_resolved: !!lead_source_id });
}

function deriveMarket(payload: Record<string, unknown>): string | null {
  const state = String(payload.callerstate ?? "").toUpperCase();
  const city = String(payload.callercity ?? "").toLowerCase();
  if (state === "TN" || city.includes("nashville")) return "nashville";
  if (state === "NC" || city.includes("greensboro")) return "greensboro";
  if (state === "GA" || city.includes("atlanta")) return "atlanta";
  return null;
}
