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

  let callsUpserted = 0;
  let leadsUpserted = 0;
  let errors = 0;

  for (const call of calls) {
    const externalId = String(call.legId ?? call.id ?? "");
    if (!externalId) continue;

    const direction = (call.direction ?? "inbound").toLowerCase().includes("out") ? "outbound" : "inbound";

    // call-history/v1 perspective: `caller` is always the local extension,
    // `callee` is always the other party. So the EXTERNAL number is `callee.number`
    // for both INBOUND (someone calling Matt) and OUTBOUND (Matt calling out).
    // Older v2 fields kept as fallback.
    const externalRaw =
      call.callee?.number ?? (direction === "inbound" ? call.callerNumber : call.calledNumber) ?? null;
    const localRaw =
      call.caller?.number ?? (direction === "inbound" ? call.calledNumber : call.callerNumber) ?? null;
    const externalNorm = normalizePhone(externalRaw);
    const localNorm = normalizePhone(localRaw);

    // The line/DID that received the call. For attribution, match this against
    // lead_sources.goto_number.
    const ownerPhoneNorm = normalizePhone(call.ownerPhoneNumber ?? null);

    const participants = flattenParticipants(call.participants);

    // Resolve source: 1) Participants label (legacy), 2) ownerPhoneNumber match,
    // 3) the local extension (caller.number), 4) the called number fallback.
    let sourceSlug = gotoLabelToSourceSlug(participants);
    const isInternal =
      sourceSlug === null && participants !== null && participantsLooksInternal(participants);
    if (!sourceSlug) {
      const candidates = [ownerPhoneNorm, localNorm].filter((n): n is string => !!n);
      for (const n of candidates) {
        const direct = (sources ?? []).find((s) => s.goto_number && normalizePhone(s.goto_number) === n);
        if (direct) {
          sourceSlug = direct.slug;
          break;
        }
      }
    }
    if (isInternal) continue;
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

    // External party's name: prefer callee.name (often empty), fall back to
    // caller.name only for OUTBOUND (where caller IS the local user, useless),
    // or callerName (older shape).
    const externalName =
      call.callee?.name ??
      (direction === "inbound" ? null : call.caller?.name) ??
      call.callerName ??
      null;

    const { error: crErr } = await supabase.from("call_records").upsert(
      {
        source_system: "goto",
        external_id: externalId,
        caller_phone_raw: externalRaw,
        caller_phone_normalized: externalNorm,
        called_number: localNorm ?? ownerPhoneNorm,
        called_number_label: extractLabel(participants, localNorm) ?? call.caller?.name ?? null,
        call_date: callDate,
        duration_sec: durationSec,
        direction,
        call_result: callResult,
        recording_url: call.recordingUrl ?? null,
        tracking_number: ownerPhoneNorm ?? localNorm,
        lead_source_id: sourceId,
        participants,
        caller_name: externalName,
        caller_city: call.callerCity ?? null,
        caller_state: call.callerState ?? null,
      },
      { onConflict: "source_system,external_id" },
    );
    if (crErr) {
      errors += 1;
      continue;
    }
    callsUpserted += 1;

    if (direction === "inbound" && externalNorm) {
      const [first, ...rest] = (externalName ?? "").trim().split(/\s+/);
      const last = rest.join(" ") || null;

      const { error: leadErr } = await supabase.from("leads").upsert(
        {
          first_name: first || null,
          last_name: last,
          phone_normalized: externalNorm,
          phone_raw: externalRaw,
          lead_source_id: sourceId,
          source_raw: participants ?? ownerPhoneNorm ?? null,
          market: deriveMarket(call),
          status: "new",
          lead_date: callDate,
          ingestion_source: "goto_api",
          external_id: externalId,
          raw_data: call as unknown as Record<string, unknown>,
          city: call.callerCity ?? null,
          state: call.callerState ?? null,
          call_duration_sec: durationSec,
        },
        { onConflict: "ingestion_source,external_id" },
      );
      if (leadErr) errors += 1;
      else leadsUpserted += 1;
    }
  }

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
