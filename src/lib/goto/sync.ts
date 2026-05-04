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
    const externalId = String(call.id ?? "");
    if (!externalId) continue;

    const callerRaw = call.callerNumber ?? null;
    const calledRaw = call.calledNumber ?? null;
    const caller = normalizePhone(callerRaw);
    const called = normalizePhone(calledRaw);
    const participants = flattenParticipants(call.participants);

    // Resolve source: 1) Participants label, 2) called-number direct match.
    let sourceSlug = gotoLabelToSourceSlug(participants);
    let isInternal = sourceSlug === null && participants !== null && participantsLooksInternal(participants);
    if (!sourceSlug && called) {
      const direct = (sources ?? []).find((s) => s.goto_number === called);
      if (direct) sourceSlug = direct.slug;
    }

    // Skip internal traffic entirely.
    if (isInternal) continue;

    const sourceId = sourceSlug ? slugToId.get(sourceSlug) ?? null : null;

    const callDate = call.startTime ?? new Date().toISOString();
    const duration = typeof call.duration === "number" ? call.duration : null;
    const direction = (call.direction ?? "inbound").toLowerCase().includes("out") ? "outbound" : "inbound";

    const { error: crErr } = await supabase.from("call_records").upsert(
      {
        source_system: "goto",
        external_id: externalId,
        caller_phone_raw: callerRaw,
        caller_phone_normalized: caller,
        called_number: called,
        called_number_label: extractLabel(participants, called),
        call_date: callDate,
        duration_sec: duration,
        direction,
        call_result: normalizeResult(call.result, duration),
        recording_url: call.recordingUrl ?? null,
        tracking_number: called,
        lead_source_id: sourceId,
        participants,
        caller_name: call.callerName ?? null,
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

    if (direction === "inbound" && caller) {
      const callerName = call.callerName ?? "";
      const [first, ...rest] = callerName.trim().split(/\s+/);
      const last = rest.join(" ") || null;

      const { error: leadErr } = await supabase.from("leads").upsert(
        {
          first_name: first || null,
          last_name: last,
          phone_normalized: caller,
          phone_raw: callerRaw,
          lead_source_id: sourceId,
          source_raw: participants,
          market: deriveMarket(call),
          status: "new",
          lead_date: callDate,
          ingestion_source: "goto_api",
          external_id: externalId,
          raw_data: call as unknown as Record<string, unknown>,
          city: call.callerCity ?? null,
          state: call.callerState ?? null,
          call_duration_sec: duration,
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
