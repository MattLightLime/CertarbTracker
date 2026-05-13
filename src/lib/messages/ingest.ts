import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizePhone } from "@/lib/utils/phone";

/**
 * Shared inbound/outbound SMS ingestion for GoTo Connect and CallRail.
 *
 * Both providers POST SMS events to the SAME webhook URLs we already use for
 * calls (`/api/webhooks/goto` and `/api/webhooks/callrail`). The route handlers
 * call `detectSmsPayload(...)` to decide whether an incoming event is a text;
 * if so, they parse it and hand the result to `commitMessage(...)`.
 *
 * Upsert key: (source_system, external_id). Inbound texts also call
 * `upsert_lead_by_phone` — same RPC the call webhooks use — so a new texter
 * becomes a lead, and an existing lead's `contact_count` increments.
 */

export type ParsedSms = {
  externalId: string;
  direction: "inbound" | "outbound";
  contactPhoneRaw: string | null;
  contactPhoneNorm: string | null;
  trackingRaw: string | null;
  trackingNorm: string | null;
  body: string;
  mediaUrls: string[] | null;
  messageDate: string;
  contactName: string | null;
  contactCity?: string | null;
  contactState?: string | null;
  contactZip?: string | null;
};

// -----------------------------------------------------------------------------
// CallRail SMS detection + parsing
// -----------------------------------------------------------------------------

/**
 * Returns true if the CallRail payload looks like an SMS event (vs. a call).
 * Calls have `duration` / `recording_url`; texts have `message` and a TXT id.
 */
export function isCallRailSmsPayload(payload: Record<string, unknown>): boolean {
  if (typeof payload.message === "string") return true;
  if (payload.type === "text" || payload.resource_type === "text") return true;
  const id = String(payload.id ?? "");
  if (id.startsWith("TXT")) return true;
  return false;
}

export function parseCallRailSms(payload: Record<string, unknown>): ParsedSms | null {
  const externalId = String(payload.id ?? payload.message_id ?? "");
  if (!externalId) return null;

  const direction = String(payload.direction ?? "inbound").toLowerCase() === "outbound"
    ? "outbound"
    : "inbound";

  const customerRaw = (payload.customer_phone_number ?? payload.caller_phone_number ?? null) as
    | string
    | null;
  const trackingRaw = (payload.tracking_phone_number ??
    payload.business_phone_number ??
    payload.destination_number ??
    null) as string | null;

  const body = String(payload.message ?? payload.text ?? payload.body ?? "");
  const media = Array.isArray(payload.media)
    ? (payload.media as unknown[]).map((m) => (typeof m === "string" ? m : String((m as Record<string, unknown>)?.url ?? ""))).filter(Boolean)
    : null;

  const dateStr = String(
    payload.sent_at ?? payload.created_at ?? payload.start_time ?? new Date().toISOString(),
  );

  return {
    externalId,
    direction,
    contactPhoneRaw: customerRaw,
    contactPhoneNorm: normalizePhone(customerRaw),
    trackingRaw,
    trackingNorm: normalizePhone(trackingRaw),
    body,
    mediaUrls: media && media.length ? media : null,
    messageDate: dateStr,
    contactName: (payload.customer_name ?? payload.callername ?? null) as string | null,
    contactCity: (payload.customer_city ?? payload.callercity ?? null) as string | null,
    contactState: (payload.customer_state ?? payload.callerstate ?? null) as string | null,
    contactZip: (payload.customer_zip ?? payload.callerzip ?? null) as string | null,
  };
}

// -----------------------------------------------------------------------------
// GoTo SMS detection + parsing
// -----------------------------------------------------------------------------

/**
 * Returns true if the GoTo payload looks like a messaging event (vs. a call).
 * GoTo voice events come on `state.participants` + `metadata.callCreated`;
 * messaging events carry `state.body` / `state.text` and a messageId.
 */
export function isGotoSmsPayload(payload: Record<string, unknown>): boolean {
  const meta = (payload.metadata ?? {}) as Record<string, unknown>;
  const state = (payload.state ?? {}) as Record<string, unknown>;
  if (typeof state.body === "string" || typeof state.text === "string") return true;
  if (typeof payload.body === "string" && typeof payload.from !== "undefined") return true;
  const type = String(meta.type ?? state.type ?? "").toUpperCase();
  if (type === "MESSAGE" || type === "SMS" || type === "MMS") return true;
  if (meta.messageId || payload.messageId) return true;
  return false;
}

export function parseGotoSms(payload: Record<string, unknown>): ParsedSms | null {
  const meta = (payload.metadata ?? {}) as Record<string, unknown>;
  const state = (payload.state ?? {}) as Record<string, unknown>;

  const externalId = String(
    meta.messageId ?? state.id ?? payload.messageId ?? payload.id ?? "",
  );
  if (!externalId) return null;

  const direction = String(meta.direction ?? state.direction ?? payload.direction ?? "")
    .toUpperCase() === "OUTBOUND"
    ? "outbound"
    : "inbound";

  const body = String(state.body ?? state.text ?? payload.body ?? payload.text ?? "");

  // GoTo can express from/to as objects or strings; arrays for multi-recipient.
  const fromObj = state.from ?? payload.from;
  const toObj = state.to ?? payload.to;
  const fromRaw = pickPhone(fromObj);
  const toRaw = pickPhone(Array.isArray(toObj) ? toObj[0] : toObj);

  const contactRaw = direction === "outbound" ? toRaw : fromRaw;
  const trackingRaw = direction === "outbound" ? fromRaw : toRaw;

  const media = Array.isArray(state.media ?? payload.media)
    ? ((state.media ?? payload.media) as unknown[])
        .map((m) => (typeof m === "string" ? m : String((m as Record<string, unknown>)?.url ?? "")))
        .filter(Boolean)
    : null;

  const dateStr = String(
    meta.timestamp ?? state.timestamp ?? meta.createdAt ?? payload.timestamp ?? new Date().toISOString(),
  );

  const contactName = pickName(direction === "outbound" ? toObj : fromObj);

  return {
    externalId,
    direction,
    contactPhoneRaw: contactRaw,
    contactPhoneNorm: normalizePhone(contactRaw),
    trackingRaw,
    trackingNorm: normalizePhone(trackingRaw),
    body,
    mediaUrls: media && media.length ? media : null,
    messageDate: dateStr,
    contactName,
  };
}

// -----------------------------------------------------------------------------
// Commit
// -----------------------------------------------------------------------------

export async function commitMessage(
  supabase: SupabaseClient,
  source: "goto" | "callrail",
  parsed: ParsedSms,
  rawPayload: unknown,
): Promise<{ ok: boolean; error?: string }> {
  // Attribution: prefer tracking_numbers (1-to-many), fall back to legacy
  // lead_sources.{callrail_number, goto_number} columns. Mirrors the call
  // webhook resolution path.
  let lead_source_id: string | null = null;
  let tracking_number_label: string | null = null;

  if (parsed.trackingNorm) {
    const { data: tn } = await supabase
      .from("tracking_numbers")
      .select("lead_source_id, label")
      .eq("phone_normalized", parsed.trackingNorm)
      .maybeSingle();
    if (tn?.lead_source_id) {
      lead_source_id = tn.lead_source_id;
      tracking_number_label = tn.label ?? null;
    } else {
      const col = source === "callrail" ? "callrail_number" : "goto_number";
      const { data } = await supabase
        .from("lead_sources")
        .select("id, slug")
        .eq(col, parsed.trackingNorm)
        .maybeSingle();
      if (data) {
        lead_source_id = data.id;
        tracking_number_label = data.slug;
      }
    }
  }

  const { error } = await supabase.from("text_messages").upsert(
    {
      source_system: source,
      external_id: parsed.externalId,
      direction: parsed.direction,
      contact_phone_raw: parsed.contactPhoneRaw,
      contact_phone_normalized: parsed.contactPhoneNorm,
      contact_name: parsed.contactName,
      tracking_number: parsed.trackingNorm,
      tracking_number_label,
      body: parsed.body,
      media_urls: parsed.mediaUrls,
      message_date: parsed.messageDate,
      lead_source_id,
      raw_payload: rawPayload as Record<string, unknown>,
    },
    { onConflict: "source_system,external_id" },
  );
  if (error) return { ok: false, error: error.message };

  // Inbound only: upsert a lead the same way the call webhooks do. RPC handles
  // dedupe + excluded-phone skipping; outbound texts don't represent a new
  // lead so we don't touch the leads table on those.
  if (parsed.direction === "inbound" && parsed.contactPhoneNorm) {
    const [first, ...rest] = (parsed.contactName ?? "").trim().split(/\s+/);
    const last = rest.join(" ") || null;

    await supabase.rpc("upsert_lead_by_phone", {
      p_phone: parsed.contactPhoneNorm,
      p_phone_raw: parsed.contactPhoneRaw,
      p_first_name: first || null,
      p_last_name: last,
      p_email: null,
      p_lead_source_id: lead_source_id,
      p_source_raw: tracking_number_label ?? parsed.trackingNorm ?? null,
      p_market: deriveMarket(parsed),
      p_lead_date: parsed.messageDate,
      p_ingestion_source: source === "goto" ? "goto_sms" : "callrail_sms",
      p_external_id: parsed.externalId,
      p_raw_data: (rawPayload ?? {}) as Record<string, unknown>,
      p_city: parsed.contactCity ?? null,
      p_state: parsed.contactState ?? null,
      p_zip: parsed.contactZip ?? null,
      p_call_duration_sec: null,
    });
  }

  return { ok: true };
}

function deriveMarket(parsed: ParsedSms): string | null {
  const state = (parsed.contactState ?? "").toUpperCase();
  const city = (parsed.contactCity ?? "").toLowerCase();
  if (state === "TN" || city.includes("nashville")) return "nashville";
  if (state === "NC" || city.includes("greensboro")) return "greensboro";
  if (state === "GA" || city.includes("atlanta")) return "atlanta";
  return null;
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
