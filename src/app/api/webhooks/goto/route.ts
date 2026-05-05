import { NextResponse } from "next/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { normalizePhone } from "@/lib/utils/phone";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/webhooks/goto
 *
 * Receiver for GoTo Connect call notifications. Subscribed via
 * /api/setup/goto-webhook. We accept the raw event payload, extract whatever
 * call fields are present, and upsert into call_records + leads. Idempotent
 * on (source_system='goto', external_id=<call/event id>).
 *
 * GoTo's call notification payloads vary by event type and channel
 * subscription. Common fields (defensive reads — present some of the time):
 *   - id / callId / legId / eventId
 *   - direction
 *   - startTime / endTime / answerTime
 *   - duration (ms)
 *   - from / caller (object or string)
 *   - to / callee / participants
 *   - ownerPhoneNumber
 *   - state / callState (RINGING / ANSWERED / ENDED / etc)
 */
export async function POST(req: Request) {
  const url = new URL(req.url);
  const text = await req.text();
  const supabase = createSupabaseAdmin();

  // ALWAYS log raw POSTs to data_sync_log BEFORE doing anything else, so we
  // capture every incoming request from GoTo (verification, malformed, etc).
  // Capture all headers for protocol diagnosis.
  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => {
    headers[k] = v;
  });
  await supabase.from("data_sync_log").insert({
    sync_type: "goto_webhook_event",
    source_table: "call_records",
    status: "completed",
    error_details: {
      _raw_body: text.slice(0, 4000),
      _headers: headers,
      _query: Object.fromEntries(url.searchParams),
      _received_at: new Date().toISOString(),
    },
    completed_at: new Date().toISOString(),
  });

  // Verification challenge — pass back in any of the common formats.
  const queryChallenge = url.searchParams.get("challenge") ?? url.searchParams.get("validationToken");
  if (queryChallenge) {
    return new NextResponse(queryChallenge, {
      status: 200,
      headers: { "Content-Type": "text/plain" },
    });
  }

  // Try to parse JSON; if it fails, still respond 200 so GoTo doesn't disable
  // the channel. We've already logged the raw body.
  let payload: unknown;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    return new NextResponse("OK", { status: 200 });
  }

  // Body-embedded challenge.
  if (payload && typeof payload === "object") {
    const p = payload as Record<string, unknown>;
    const bodyChallenge = p.challenge ?? p.validationToken ?? p.verificationToken;
    if (typeof bodyChallenge === "string") {
      return NextResponse.json({ challenge: bodyChallenge });
    }
  }

  if (!payload || typeof payload !== "object") {
    return NextResponse.json({ ok: true, ignored: "non-object payload" });
  }

  // Some webhooks wrap data in `{ event: { ... } }` or `{ data: { ... } }`.
  const root = payload as Record<string, unknown>;
  const candidates = [root, root.data, root.event, root.callDetails, root.call];
  let event: Record<string, unknown> | null = null;
  for (const c of candidates) {
    if (c && typeof c === "object") {
      event = c as Record<string, unknown>;
      break;
    }
  }
  if (!event) {
    return NextResponse.json({ ok: true, ignored: "no event object" });
  }

  const externalId = String(
    event.id ?? event.callId ?? event.legId ?? event.eventId ?? event.conversationId ?? "",
  );
  if (!externalId) {
    return NextResponse.json({ ok: true, ignored: "no external_id" });
  }

  // Extract call fields defensively.
  const directionStr = String(event.direction ?? event.callDirection ?? "").toUpperCase();
  const isInbound = directionStr.includes("INBOUND") || directionStr.includes("OUT"); // see GoTo direction quirk

  const fromObj = event.from ?? event.caller;
  const toObj = event.to ?? event.callee;
  const callerRaw = pickPhone(fromObj) ?? pickStringField(event, "callerNumber", "fromNumber");
  const calleeRaw = pickPhone(toObj) ?? pickStringField(event, "calledNumber", "toNumber");
  const ownerPhone = pickStringField(event, "ownerPhoneNumber", "ownerNumber");

  const callerNorm = normalizePhone(callerRaw);
  const calleeNorm = normalizePhone(calleeRaw);
  const ownerNorm = normalizePhone(ownerPhone);

  const startTime = (event.startTime ?? event.callStartTime ?? new Date().toISOString()) as string;
  const answerTime = event.answerTime as string | undefined;
  const durationMs = (() => {
    const d = event.duration ?? event.durationMs ?? event.callDuration;
    if (typeof d === "number") return d;
    if (typeof d === "string") {
      const n = Number.parseInt(d, 10);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  })();
  const durationSec = durationMs !== null ? Math.round(durationMs / 1000) : null;

  // Attribution: match any phone on the call against lead_sources.goto_number
  const { data: sources } = await supabase
    .from("lead_sources")
    .select("id, slug, goto_number");
  let sourceId: string | null = null;
  let trackingNorm: string | null = null;
  let trackingLabel: string | null = null;
  for (const s of sources ?? []) {
    const sn = normalizePhone(s.goto_number);
    if (!sn) continue;
    if (sn === calleeNorm || sn === ownerNorm || sn === callerNorm) {
      sourceId = s.id as string;
      trackingNorm = sn;
      trackingLabel = s.slug;
      break;
    }
  }

  // Customer phone is whichever side of the call ISN'T the local extension
  // / tracking number. Best-guess: caller for inbound, callee for outbound.
  const externalRaw = isInbound ? callerRaw : calleeRaw;
  const externalNorm = isInbound ? callerNorm : calleeNorm;

  const callResult = (() => {
    const state = String(event.state ?? event.callState ?? event.result ?? "").toLowerCase();
    if (state.includes("voicemail")) return "voicemail";
    if (state.includes("missed") || state.includes("noanswer") || state.includes("no_answer")) return "missed";
    if (state.includes("answer") || state.includes("complete") || state.includes("ended")) {
      return (durationSec ?? 0) > 0 || answerTime ? "answered" : "missed";
    }
    return answerTime ? "answered" : (durationSec && durationSec > 0 ? "answered" : "missed");
  })();

  // First-time check
  let isFirstTime: boolean | null = null;
  if (isInbound && externalNorm) {
    const { count } = await supabase
      .from("call_records")
      .select("id", { count: "exact", head: true })
      .eq("caller_phone_normalized", externalNorm)
      .eq("direction", "inbound")
      .neq("external_id", externalId);
    isFirstTime = (count ?? 0) === 0;
  }

  // Upsert call_record
  const { error: crErr } = await supabase.from("call_records").upsert(
    {
      source_system: "goto",
      external_id: externalId,
      caller_phone_raw: externalRaw,
      caller_phone_normalized: externalNorm,
      called_number: trackingNorm ?? calleeNorm,
      called_number_label: trackingLabel,
      call_date: startTime,
      duration_sec: durationSec,
      direction: isInbound ? "inbound" : "outbound",
      call_result: callResult,
      tracking_number: trackingNorm,
      lead_source_id: sourceId,
      caller_name: pickStringField(event, "callerName", "fromName") ?? pickName(fromObj),
      is_first_time_caller: isFirstTime,
    },
    { onConflict: "source_system,external_id" },
  );
  if (crErr) {
    return NextResponse.json({ ok: false, error: crErr.message }, { status: 500 });
  }

  // Lead upsert (inbound only with valid phone)
  if (isInbound && externalNorm) {
    const callerName =
      pickStringField(event, "callerName", "fromName") ?? pickName(fromObj) ?? "";
    const [first, ...rest] = callerName.trim().split(/\s+/);
    const last = rest.join(" ") || null;
    await supabase.from("leads").upsert(
      {
        first_name: first || null,
        last_name: last,
        phone_normalized: externalNorm,
        phone_raw: externalRaw,
        lead_source_id: sourceId,
        source_raw: trackingLabel ?? trackingNorm ?? null,
        status: "new",
        lead_date: startTime,
        ingestion_source: "goto_webhook",
        external_id: externalId,
        raw_data: event as Record<string, unknown>,
        call_duration_sec: durationSec,
      },
      { onConflict: "ingestion_source,external_id" },
    );
  }

  return NextResponse.json({ ok: true, external_id: externalId });
}

function pickPhone(obj: unknown): string | null {
  if (!obj) return null;
  if (typeof obj === "string") return obj;
  if (typeof obj === "object" && obj !== null) {
    const o = obj as Record<string, unknown>;
    const v = o.number ?? o.phone ?? o.phoneNumber ?? o.value;
    if (typeof v === "string") return v;
  }
  return null;
}

function pickName(obj: unknown): string | null {
  if (!obj || typeof obj !== "object") return null;
  const o = obj as Record<string, unknown>;
  const v = o.name ?? o.displayName;
  return typeof v === "string" ? v : null;
}

function pickStringField(obj: Record<string, unknown>, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v) return v;
  }
  return null;
}

// Some setups validate the URL via GET; respond 200 so they accept it.
export async function GET() {
  return NextResponse.json({ ok: true, ready: true });
}
