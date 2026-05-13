import { NextResponse } from "next/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { normalizePhone } from "@/lib/utils/phone";
import { commitMessage, isGotoSmsPayload, parseGotoSms } from "@/lib/messages/ingest";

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

  // SMS/MMS first: GoTo delivers messaging events to the same webhook URL.
  // If the payload looks like a text, dispatch to the shared SMS ingest and
  // return — call-parsing below would be a no-op anyway.
  if (isGotoSmsPayload(payload as Record<string, unknown>)) {
    const parsed = parseGotoSms(payload as Record<string, unknown>);
    if (parsed) {
      const res = await commitMessage(supabase, "goto", parsed, payload);
      return res.ok
        ? NextResponse.json({ ok: true, kind: "sms", external_id: parsed.externalId })
        : NextResponse.json({ ok: false, error: res.error }, { status: 500 });
    }
    return NextResponse.json({ ok: true, ignored: "sms-shaped but unparseable" });
  }

  // GoTo call-events payload (verified against docs):
  // {
  //   "metadata": { "conversationSpaceId", "direction", "accountKey", "callCreated" },
  //   "state":    { "id", "sequenceNumber", "type", "participants": [...], "timestamp" }
  // }
  const root = payload as Record<string, unknown>;
  const meta = (root.metadata ?? {}) as Record<string, unknown>;
  const state = (root.state ?? {}) as Record<string, unknown>;
  // Fall back to the older shape (some legacy webhooks use a flat object).
  const event = Object.keys(meta).length || Object.keys(state).length ? null : (root.data ?? root.event ?? root) as Record<string, unknown>;

  // External id: prefer conversationSpaceId (one per call, idempotent across
  // STARTING/ANSWERED/ENDING events). Fall back to state.id then any legacy id.
  const externalId = String(
    meta.conversationSpaceId ?? state.id ?? event?.id ?? event?.callId ?? event?.legId ?? "",
  );
  if (!externalId) {
    return NextResponse.json({ ok: true, ignored: "no external_id" });
  }

  // Direction. INBOUND in call-events = customer calling us (the natural meaning).
  const directionStr = String(meta.direction ?? event?.direction ?? "").toUpperCase();
  const isInbound = directionStr === "INBOUND";

  // Participants. Each has type {value: "LINE"|"EXTERNAL"|..., extensionNumber}
  // status {value: "RINGING"|"ANSWERED"|...}, plus phoneNumber for EXTERNAL parties.
  const participants = Array.isArray(state.participants)
    ? (state.participants as Array<Record<string, unknown>>)
    : [];

  const externalParticipant = participants.find((p) => {
    const type = (p.type as { value?: string } | undefined)?.value ?? "";
    return type === "EXTERNAL" || type === "PSTN" || type === "MOBILE";
  });
  const internalParticipant = participants.find((p) => {
    const type = (p.type as { value?: string } | undefined)?.value ?? "";
    return type === "LINE" || type === "EXTENSION" || type === "QUEUE";
  });

  const callerRaw =
    (externalParticipant?.phoneNumber as string | undefined) ??
    pickPhone(event?.from ?? event?.caller) ??
    pickStringField(event ?? {}, "callerNumber", "fromNumber");
  const calleeRaw =
    pickPhone(event?.to ?? event?.callee) ??
    pickStringField(event ?? {}, "calledNumber", "toNumber") ??
    null;
  const ownerPhone =
    (internalParticipant?.phoneNumber as string | undefined) ??
    pickStringField(event ?? {}, "ownerPhoneNumber", "ownerNumber");

  const callerNorm = normalizePhone(callerRaw);
  const calleeNorm = normalizePhone(calleeRaw);
  const ownerNorm = normalizePhone(ownerPhone);

  const startTime = String(
    meta.callCreated ?? state.timestamp ?? event?.startTime ?? new Date().toISOString(),
  );
  const answerTime = (event?.answerTime ?? meta.answerTime) as string | undefined;
  const stateType = String(state.type ?? "").toUpperCase();
  const durationMs = (() => {
    const d = event?.duration ?? event?.durationMs;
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

  // call_result inference: use participant statuses if available, else state.type
  const callResult = (() => {
    if (stateType === "ANSWERED") return "answered";
    if (stateType === "ENDED" || stateType === "ENDING") {
      const anyAnswered = participants.some(
        (p) => (p.status as { value?: string } | undefined)?.value === "ANSWERED",
      );
      return anyAnswered ? "answered" : "missed";
    }
    if (answerTime || (durationSec ?? 0) > 0) return "answered";
    return "missed";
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

  // Caller name: prefer participant displayName/name on the external party.
  const callerName = (() => {
    const fromExternal =
      (externalParticipant?.displayName as string | undefined) ??
      (externalParticipant?.name as string | undefined);
    if (fromExternal) return fromExternal;
    if (event) {
      return (
        pickStringField(event, "callerName", "fromName") ??
        pickName(event.from ?? event.caller) ??
        null
      );
    }
    return null;
  })();

  // Who answered: the participant with status ANSWERED.
  const answeredBy = participants.find(
    (p) => (p.status as { value?: string } | undefined)?.value === "ANSWERED",
  );
  const answeredByName = (answeredBy?.displayName ?? answeredBy?.name) as string | undefined;
  const answeredByExt = (answeredBy?.type as { extensionNumber?: string } | undefined)?.extensionNumber;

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
      caller_name: callerName,
      answered_by_name: answeredByName ?? null,
      answered_by_extension: answeredByExt ?? null,
      is_first_time_caller: isFirstTime,
    },
    { onConflict: "source_system,external_id" },
  );
  if (crErr) {
    return NextResponse.json({ ok: false, error: crErr.message }, { status: 500 });
  }

  // Lead upsert (inbound only with valid phone). RPC handles dedupe + skips
  // excluded phones (call_record stays, lead is not created).
  if (isInbound && externalNorm) {
    const [first, ...rest] = (callerName ?? "").trim().split(/\s+/);
    const last = rest.join(" ") || null;
    await supabase.rpc("upsert_lead_by_phone", {
      p_phone: externalNorm,
      p_phone_raw: externalRaw,
      p_first_name: first || null,
      p_last_name: last,
      p_email: null,
      p_lead_source_id: sourceId,
      p_source_raw: trackingLabel ?? trackingNorm ?? null,
      p_market: null,
      p_lead_date: startTime,
      p_ingestion_source: "goto_webhook",
      p_external_id: externalId,
      p_raw_data: payload as Record<string, unknown>,
      p_city: null,
      p_state: null,
      p_zip: null,
      p_call_duration_sec: durationSec,
    });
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
