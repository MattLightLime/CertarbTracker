/**
 * Call dedupe — two passes, in this order:
 *
 *   1. Within-source: a single inbound call sometimes produces multiple
 *      records from the SAME source — GoTo's API splits ring-group calls
 *      into one record per leg (different legId), or a customer redials
 *      twice in 30s. Records are clustered by (source, caller, tracking)
 *      with a rolling 120s window; within a cluster the canonical is the
 *      first ANSWERED call (so a redial that eventually got answered drops
 *      out of missed-followup), falling back to the earliest call.
 *
 *   2. Cross-system: GoTo records that mirror CallRail records (CallRail
 *      forwards into GoTo, both systems log the call). The downstream GoTo
 *      record is flagged as a duplicate of the upstream CallRail one when
 *      caller phone matches and call_date is within ±120s. This pass only
 *      considers GoTo rows that aren't already flagged from pass 1, so
 *      within-source canonicals are the ones eligible to be promoted to
 *      cross-system duplicates.
 *
 * Records aren't deleted — both stay queryable for forensics. The UI
 * filters is_duplicate=false by default. Leads are unique per phone
 * (write-side dedupe in upsert_lead_by_phone RPC) so this routine no
 * longer touches the leads table.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

const TIME_WINDOW_SECONDS = 120;

export interface DedupeResult {
  call_records_marked: number;
}

export async function dedupeCallRecords(
  supabase: SupabaseClient,
  options: { sinceHours?: number } = {},
): Promise<DedupeResult> {
  const sinceHours = options.sinceHours ?? 24 * 7;
  const sinceIso = new Date(Date.now() - sinceHours * 3600 * 1000).toISOString();

  let callRecordsMarked = 0;

  // ---------------------------------------------------------------------------
  // Pass 1: within-source dedupe (ring-group legs, rapid redials).
  // ---------------------------------------------------------------------------
  callRecordsMarked += await dedupeWithinSource(supabase, sinceIso);

  // ---------------------------------------------------------------------------
  // Pass 2: cross-system dedupe (CallRail forwarding into GoTo).
  // ---------------------------------------------------------------------------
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

  const callMarkings: Array<{ id: string; duplicate_of_id: string }> = [];
  for (const g of goto ?? []) {
    if (!g.caller_phone_normalized || !g.call_date) continue;
    if (g.is_duplicate) continue; // already flagged (within-source pass or earlier cross-system run)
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

  for (const m of callMarkings) {
    const { error } = await supabase
      .from("call_records")
      .update({ is_duplicate: true, duplicate_of_id: m.duplicate_of_id })
      .eq("id", m.id);
    if (!error) callRecordsMarked += 1;
  }

  return { call_records_marked: callRecordsMarked };
}

/**
 * Cluster recent inbound calls by (source_system, caller, tracking_number)
 * with a rolling 120s window; mark non-canonical rows duplicate. Canonical
 * within a cluster: first ANSWERED call if any, otherwise the earliest.
 *
 * Skips rows that already have is_duplicate=true so we don't churn the flag
 * on re-runs.
 */
async function dedupeWithinSource(
  supabase: SupabaseClient,
  sinceIso: string,
): Promise<number> {
  const { data: rows } = await supabase
    .from("call_records")
    .select(
      "id, source_system, caller_phone_normalized, tracking_number, call_date, call_result, is_duplicate, duplicate_of_id",
    )
    .eq("direction", "inbound")
    .gte("call_date", sinceIso)
    .not("caller_phone_normalized", "is", null)
    .not("tracking_number", "is", null)
    .limit(20000);

  if (!rows || rows.length === 0) return 0;

  type Row = {
    id: string;
    source_system: string;
    caller_phone_normalized: string;
    tracking_number: string;
    call_date: string;
    call_result: string | null;
    is_duplicate: boolean | null;
    duplicate_of_id: string | null;
    ts: number;
  };

  const enriched: Row[] = (rows as Row[]).map((r) => ({
    ...r,
    ts: new Date(r.call_date).getTime(),
  }));

  // Sort so cluster-walking just inspects the previous row.
  enriched.sort((a, b) => {
    if (a.source_system !== b.source_system)
      return a.source_system.localeCompare(b.source_system);
    if (a.caller_phone_normalized !== b.caller_phone_normalized)
      return a.caller_phone_normalized.localeCompare(b.caller_phone_normalized);
    if (a.tracking_number !== b.tracking_number)
      return a.tracking_number.localeCompare(b.tracking_number);
    return a.ts - b.ts;
  });

  const updates: Array<{ id: string; duplicate_of_id: string }> = [];
  let cluster: Row[] = [];

  const flushCluster = () => {
    if (cluster.length <= 1) return;
    const canonical =
      cluster.find((r) => r.call_result === "answered") ?? cluster[0];
    for (const r of cluster) {
      if (r.id === canonical.id) continue;
      if (r.is_duplicate === true && r.duplicate_of_id === canonical.id) continue;
      updates.push({ id: r.id, duplicate_of_id: canonical.id });
    }
  };

  for (const r of enriched) {
    const last = cluster[cluster.length - 1];
    const sameKey =
      last &&
      last.source_system === r.source_system &&
      last.caller_phone_normalized === r.caller_phone_normalized &&
      last.tracking_number === r.tracking_number;
    const inWindow = last && r.ts - last.ts <= TIME_WINDOW_SECONDS * 1000;
    if (sameKey && inWindow) {
      cluster.push(r);
    } else {
      flushCluster();
      cluster = [r];
    }
  }
  flushCluster();

  let marked = 0;
  for (const u of updates) {
    const { error } = await supabase
      .from("call_records")
      .update({ is_duplicate: true, duplicate_of_id: u.duplicate_of_id })
      .eq("id", u.id);
    if (!error) marked += 1;
  }
  return marked;
}
