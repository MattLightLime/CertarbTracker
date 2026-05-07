/**
 * Orchestrates a single GoTo Connect sync run:
 *   1. Determines the time window (last successful sync → now, capped at 7d).
 *   2. Refreshes the OAuth access token.
 *   3. Pulls call records for the window.
 *   4. For each call:
 *        - Resolves the lead_source via Participants → GOTO_LABEL_TO_SOURCE.
 *        - Upserts call_records (idempotent on source_system + external_id).
 *        - Upserts a lead (idempotent on ingestion_source + external_id).
 *   5. Logs everything to data_sync_log.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizePhone } from "@/lib/utils/phone";
import { gotoLabelToSourceSlug } from "@/lib/utils/goto-labels";
import { finishSync, startSync } from "@/lib/sync/log";
import { dedupeCallRecords } from "@/lib/dedupe/calls";
import { getGotoAccessToken } from "./auth";
import { flattenParticipants, getGotoUserInfo, pullGotoCalls, type RawGotoCall } from "./calls";

const MAX_WINDOW_DAYS = 7;
const DEFAULT_LOOKBACK_HOURS = 6;

export interface SyncGotoResult {
  ok: boolean;
  window_start: string;
  window_end: string;
  calls_pulled: number;
  call_records_upserted: number;
  leads_upserted: number;
  errors: number;
  endpoint_used?: string;
  message?: string;
}

export async function syncGotoCalls(supabase: SupabaseClient): Promise<SyncGotoResult> {
  const until = new Date();
  const since = await resolveSinceCursor(supabase, until);

  const logId = await startSync(supabase, {
    sync_type: "goto_pull",
    source_table: "call_records",
    batch_id: until.toISOString(),
  });

  let calls: RawGotoCall[] = [];
  let endpointUsed: string | undefined;
  try {
    const tokens = await getGotoAccessToken(supabase);
    const user = await getGotoUserInfo(tokens);
    const result = await pullGotoCalls(tokens, since, until, user);
    calls = result.calls;
    endpointUsed = result.endpointUsed;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finishSync(supabase, logId, "failed", {}, { message });
    return {
      ok: false,
      window_start: since.toISOString(),
      window_end: until.toISOString(),
      calls_pulled: 0,
      call_records_upserted: 0,
      leads_upserted: 0,
      errors: 1,
      message,
    };
  }

  // Resolve source-slug → uuid map once.
  const { data: sources } = await supabase
    .from("lead_sources")
    .select("id, slug, callrail_number, goto_number, goto_label");
  const slugToId = new Map((sources ?? []).map((s) => [s.slug, s.id as string]));

  // Pre-process: filter to inbound (customer-calling-us) only, and pre-compute
  // first-time-caller using existing call_records + chronological order in
  // this batch. This way we mark the FIRST occurrence of each phone as
  // first_time_caller=true and subsequent calls as false, even within a
  // single sync run.
  const inboundCustomerCalls = calls.filter((call) => {
    const rawDirection = (call.direction ?? "").toUpperCase();
    return rawDirection.includes("OUT"); // customer→staff in GoTo terminology
  });

  // Sort chronologically — earliest first — so first-time detection is correct.
  inboundCustomerCalls.sort((a, b) => {
    const aT = a.startTime ? new Date(a.startTime).getTime() : 0;
    const bT = b.startTime ? new Date(b.startTime).getTime() : 0;
    return aT - bT;
  });

  // Look up which phones already have a call_record in the DB (from earlier syncs).
  const phonesInBatch = new Set<string>();
  for (const c of inboundCustomerCalls) {
    const p = normalizePhone(c.caller?.number ?? null);
    if (p) phonesInBatch.add(p);
  }
  const knownPhones = new Set<string>();
  if (phonesInBatch.size > 0) {
    const phoneList = [...phonesInBatch];
    // Chunk to stay under .in() URL length limits.
    for (let i = 0; i < phoneList.length; i += 200) {
      const chunk = phoneList.slice(i, i + 200);
      const { data } = await supabase
        .from("call_records")
        .select("caller_phone_normalized")
        .in("caller_phone_normalized", chunk)
        .eq("direction", "inbound");
      for (const r of data ?? []) {
        if (r.caller_phone_normalized) knownPhones.add(r.caller_phone_normalized);
      }
    }
  }
  const seenInBatch = new Set<string>();

  let callsUpserted = 0;
  let leadsUpserted = 0;
  let errors = 0;

  for (const call of inboundCustomerCalls) {
    const externalId = String(call.legId ?? call.id ?? "");
    if (!externalId) continue;

    const directionStored: "inbound" | "outbound" = "inbound";

    const callerRaw = call.caller?.number ?? null;
    const calleeRaw = call.callee?.number ?? null;
    const callerNorm = normalizePhone(callerRaw);
    const calleeNorm = normalizePhone(calleeRaw);
    const ownerPhoneNorm = normalizePhone(call.ownerPhoneNumber ?? null);

    // Customer is in caller, staff is in callee for these legs.
    const externalRaw = callerRaw;
    const externalNorm = callerNorm;
    const isCustomerCall = true;

    // Source attribution: try to find a configured tracking number on the
    // call. For customer calls, the tracking number lives in callee or
    // ownerPhoneNumber (the line they dialed). For staff outbound, we can
    // still match if relevant.
    let trackingMatch: { slug: string; trackingNorm: string } | null = null;
    for (const s of sources ?? []) {
      if (!s.goto_number) continue;
      const sn = normalizePhone(s.goto_number);
      if (!sn) continue;
      if (sn === calleeNorm || sn === ownerPhoneNorm || sn === callerNorm) {
        trackingMatch = { slug: s.slug, trackingNorm: sn };
        break;
      }
    }

    const participants = flattenParticipants(call.participants);
    if (participants !== null && participantsLooksInternal(participants)) continue;

    let sourceSlug: string | null = trackingMatch?.slug ?? gotoLabelToSourceSlug(participants);
    const sourceId = sourceSlug ? slugToId.get(sourceSlug) ?? null : null;

    const callDate = call.startTime ?? new Date().toISOString();
    // GoTo's duration is in MILLISECONDS — convert to seconds.
    const durationMs = typeof call.duration === "number" ? call.duration : null;
    const durationSec = durationMs !== null ? Math.round(durationMs / 1000) : null;

    const callResult = (() => {
      if (call.answerTime) return "answered";
      if (call.result) return normalizeResult(call.result, durationSec);
      return durationSec && durationSec > 0 ? "answered" : "missed";
    })();

    // External party's name: for customer calls, that's caller.name (often
    // a CNAM like "MIDVALE UT" or a real name).
    const externalName = isCustomerCall
      ? (call.caller?.name ?? null)
      : (call.callee?.name ?? null);

    const trackingNumberRecorded = trackingMatch?.trackingNorm ?? ownerPhoneNorm ?? null;

    // Who answered: callee.name is the staff member's display name; calleeRaw
    // is their extension number (e.g. "010004"). Only set if duration > 0
    // (i.e., the call was actually answered).
    const wasAnswered = callResult === "answered" || (durationSec ?? 0) > 0;
    const answeredByName = wasAnswered ? call.callee?.name ?? null : null;
    const answeredByExtension = wasAnswered ? calleeRaw : null;

    // First-time caller: this phone has no prior call_records AND we haven't
    // seen it earlier in this batch.
    let isFirstTime: boolean | null = null;
    if (externalNorm) {
      isFirstTime = !knownPhones.has(externalNorm) && !seenInBatch.has(externalNorm);
      seenInBatch.add(externalNorm);
    }

    const { error: crErr } = await supabase.from("call_records").upsert(
      {
        source_system: "goto",
        external_id: externalId,
        caller_phone_raw: externalRaw,
        caller_phone_normalized: externalNorm,
        called_number: trackingNumberRecorded,
        called_number_label: trackingMatch?.slug ?? extractLabel(participants, trackingNumberRecorded) ?? null,
        call_date: callDate,
        duration_sec: durationSec,
        direction: directionStored,
        call_result: callResult,
        recording_url: call.recordingUrl ?? null,
        tracking_number: trackingNumberRecorded,
        lead_source_id: sourceId,
        participants,
        caller_name: externalName,
        caller_city: call.callerCity ?? null,
        caller_state: call.callerState ?? null,
        answered_by_name: answeredByName,
        answered_by_extension: answeredByExtension,
        is_first_time_caller: isFirstTime,
      },
      { onConflict: "source_system,external_id" },
    );
    if (crErr) {
      errors += 1;
      continue;
    }
    callsUpserted += 1;

    // Lead creation: customer-initiated calls only (GoTo "OUTBOUND" legs)
    // with a valid 10-digit external phone. Staff outbound dialing doesn't
    // create leads. We still keep the strict tracking-number requirement
    // OFF here — many real customer calls route through queues/IVRs that
    // strip the original DID before we see the leg, so we'd lose them.
    // Phone matching against Jobber will sort signal from noise.
    if (isCustomerCall && externalNorm) {
      const [first, ...rest] = (externalName ?? "").trim().split(/\s+/);
      const last = rest.join(" ") || null;

      const { data: leadId, error: leadErr } = await supabase.rpc("upsert_lead_by_phone", {
        p_phone: externalNorm,
        p_phone_raw: externalRaw,
        p_first_name: first || null,
        p_last_name: last,
        p_email: null,
        p_lead_source_id: sourceId,
        p_source_raw: participants ?? ownerPhoneNorm ?? null,
        p_market: deriveMarket(call),
        p_lead_date: callDate,
        p_ingestion_source: "goto_api",
        p_external_id: externalId,
        p_raw_data: call as unknown as Record<string, unknown>,
        p_city: call.callerCity ?? null,
        p_state: call.callerState ?? null,
        p_zip: null,
        p_call_duration_sec: durationSec,
      });
      if (leadErr) errors += 1;
      else if (leadId) leadsUpserted += 1;
    }
  }

  // Run cross-system + within-source dedupe so leg-duplicates (one logical
  // call recorded as multiple records) get is_duplicate=true. Failure here
  // shouldn't fail the sync.
  await dedupeCallRecords(supabase, { sinceHours: 24 * 14 }).catch(() => {
    /* dedupe failure shouldn't fail the sync */
  });

  const status = errors > 0 ? "partial" : "completed";
  await finishSync(supabase, logId, status, {
    records_processed: calls.length,
    records_created: leadsUpserted,
    records_updated: callsUpserted,
    records_errored: errors,
  });

  return {
    ok: errors === 0,
    window_start: since.toISOString(),
    window_end: until.toISOString(),
    calls_pulled: calls.length,
    call_records_upserted: callsUpserted,
    leads_upserted: leadsUpserted,
    errors,
    endpoint_used: endpointUsed,
  };
}

/** Cursor: most-recent successful goto_pull, otherwise N hours ago. */
async function resolveSinceCursor(supabase: SupabaseClient, until: Date): Promise<Date> {
  const { data } = await supabase
    .from("data_sync_log")
    .select("started_at, completed_at")
    .eq("sync_type", "goto_pull")
    .in("status", ["completed", "partial"])
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  let since: Date;
  if (data?.completed_at) {
    since = new Date(data.completed_at);
    // 5-minute overlap to catch in-flight calls.
    since.setMinutes(since.getMinutes() - 5);
  } else {
    since = new Date(until.getTime() - DEFAULT_LOOKBACK_HOURS * 3600 * 1000);
  }

  // Cap window at MAX_WINDOW_DAYS to avoid hitting GoTo rate limits on first run.
  const cap = new Date(until.getTime() - MAX_WINDOW_DAYS * 86_400 * 1000);
  if (since < cap) since = cap;
  return since;
}

function participantsLooksInternal(p: string): boolean {
  return /TCATS HQ|^HQ$|HEADQUARTERS/i.test(p);
}

function extractLabel(participants: string | null, called: string | null): string | null {
  if (!participants) return null;
  if (called && participants.includes(called)) {
    // Try to grab the label adjacent to the matched number.
    const parts = participants.split(/\s*\|\s*/);
    for (const part of parts) {
      if (part.includes(called)) return part.replace(called, "").trim() || null;
    }
  }
  return participants.split(/\s*\|\s*/)[0]?.trim() || null;
}

function normalizeResult(raw: string | undefined, duration: number | null): string | null {
  if (!raw) return duration && duration > 0 ? "answered" : "missed";
  const lower = raw.toLowerCase();
  if (lower.includes("voicemail")) return "voicemail";
  if (lower.includes("missed") || lower.includes("noans")) return "missed";
  if (lower.includes("answered") || lower.includes("complete")) return "answered";
  return raw;
}

function deriveMarket(call: RawGotoCall): string | null {
  const state = (call.callerState ?? "").toUpperCase();
  const city = (call.callerCity ?? "").toLowerCase();
  if (state === "TN" || city.includes("nashville")) return "nashville";
  if (state === "NC" || city.includes("greensboro")) return "greensboro";
  if (state === "GA" || city.includes("atlanta")) return "atlanta";
  return null;
}
