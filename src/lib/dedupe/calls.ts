/**
 * Cross-system call dedupe.
 *
 * Some GoTo tracking numbers forward through CallRail trackers (CallRail
 * answers first, then forwards). Both systems log the same call independently.
 * To avoid double-counting we flag the downstream record (GoTo) as a
 * duplicate of the upstream record (CallRail) when:
 *   - same caller_phone_normalized
 *   - same direction='inbound'
 *   - call_date within ±120 seconds
 *
 * Records aren't deleted — both stay queryable for forensics. The UI
 * filters is_duplicate=false by default. Leads are now unique per phone
 * (write-side dedupe in the upsert_lead_by_phone RPC) so this routine no
 * longer needs to walk the leads table.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

const TIME_WINDOW_SECONDS = 120;

export interface DedupeResult {
  call_records_marked: number;
}

/**
 * Walk every recent inbound call and flag GoTo records as duplicates of any
 * CallRail record with the same caller phone within ±120 seconds. Idempotent
 * — running again only flips records not already flagged.
 */
export async function dedupeCallRecords(
  supabase: SupabaseClient,
  options: { sinceHours?: number } = {},
): Promise<DedupeResult> {
  const sinceHours = options.sinceHours ?? 24 * 7;
  const sinceIso = new Date(Date.now() - sinceHours * 3600 * 1000).toISOString();

  // Pull GoTo and CallRail inbound rows in the window. Small enough volumes
  // (few thousand max per week) to do the matching client-side.
  const [{ data: goto = [] }, { data: callrail = [] }] = await Promise.all([
    supabase
      .from("call_records")
      .select("id, caller_phone_normalized, call_date, is_duplicate, external_id")
      .eq("source_system", "goto")
      .eq("direction", "inbound")
      .gte("call_date", sinceIso)
      .not("caller_phone_normalized", "is", null)
      .limit(20000),
    supabase
      .from("call_records")
      .select("id, caller_phone_normalized, call_date, external_id")
      .eq("source_system", "callrail")
      .eq("direction", "inbound")
      .gte("call_date", sinceIso)
      .not("caller_phone_normalized", "is", null)
      .limit(20000),
  ]);

  // Index CallRail rows by phone for fast lookup.
  const callrailByPhone = new Map<
    string,
    Array<{ id: string; ts: number; external_id: string }>
  >();
  for (const c of callrail ?? []) {
    if (!c.caller_phone_normalized || !c.call_date) continue;
    const arr = callrailByPhone.get(c.caller_phone_normalized) ?? [];
    arr.push({
      id: c.id,
      ts: new Date(c.call_date).getTime(),
      external_id: c.external_id,
    });
    callrailByPhone.set(c.caller_phone_normalized, arr);
  }

  // For each GoTo row, find the closest CallRail row by phone within window.
  const callMarkings: Array<{ id: string; duplicate_of_id: string }> = [];
  for (const g of goto ?? []) {
    if (!g.caller_phone_normalized || !g.call_date) continue;
    if (g.is_duplicate) continue; // already flagged
    const candidates = callrailByPhone.get(g.caller_phone_normalized) ?? [];
    const gTs = new Date(g.call_date).getTime();
    let best: { id: string; deltaMs: number } | null = null;
    for (const cr of candidates) {
      const delta = Math.abs(gTs - cr.ts);
      if (delta <= TIME_WINDOW_SECONDS * 1000) {
        if (!best || delta < best.deltaMs) {
          best = { id: cr.id, deltaMs: delta };
        }
      }
    }
    if (best) {
      callMarkings.push({ id: g.id, duplicate_of_id: best.id });
    }
  }

  // Flag the GoTo call_records as duplicates of their matching CallRail records.
  let callRecordsMarked = 0;
  for (let i = 0; i < callMarkings.length; i += 100) {
    const chunk = callMarkings.slice(i, i + 100);
    for (const m of chunk) {
      const { error } = await supabase
        .from("call_records")
        .update({ is_duplicate: true, duplicate_of_id: m.duplicate_of_id })
        .eq("id", m.id);
      if (!error) callRecordsMarked += 1;
    }
  }

  return { call_records_marked: callRecordsMarked };
}
