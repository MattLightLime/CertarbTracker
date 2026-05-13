/**
 * Account-wide GoTo call sync via the Call Events Report API summaries.
 *
 * Verified against actual API responses: the summaries endpoint already
 * carries the customer phone (`caller.number`) + tracking line
 * (`caller.type.number`) + outcome. No need to fetch per-call detail
 * unless we want IVR routing/recording metadata. Skipping the per-call
 * fetch makes this an order of magnitude cheaper API-wise.
 *
 * Captures every call: queue-routed, AI receptionist, multi-user, missed.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizePhone } from "@/lib/utils/phone";
import { finishSync, startSync } from "@/lib/sync/log";
import { getGotoAccessToken } from "./auth";
import { getGotoUserInfo } from "./calls";
import { dedupeCallRecords } from "@/lib/dedupe/calls";
import {
  listCallReportSummaries,
  parseCallSummary,
} from "./reports";

const MAX_WINDOW_DAYS = 7;
const DEFAULT_LOOKBACK_HOURS = 6;

export interface SyncGotoReportsResult {
  ok: boolean;
  window_start: string;
  window_end: string;
  summaries_listed: number;
  reports_fetched: number; // 0 with the summary-only path; kept for UI compat
  call_records_upserted: number;
  leads_upserted: number;
  errors: number;
  endpoint_used?: string;
  message?: string;
}

export async function syncGotoCallReports(
  supabase: SupabaseClient,
  options: { backfillDays?: number } = {},
): Promise<SyncGotoReportsResult> {
  const until = new Date();
  const since = options.backfillDays
    ? new Date(until.getTime() - options.backfillDays * 86_400_000)
    : await resolveSinceCursor(supabase, until);

  const logId = await startSync(supabase, {
    sync_type: "goto_reports_pull",
    source_table: "call_records",
    batch_id: until.toISOString(),
  });

  let summaries: Awaited<ReturnType<typeof listCallReportSummaries>> = [];
  try {
    const tokens = await getGotoAccessToken(supabase);
    const info = await getGotoUserInfo(tokens);
    const accountKey = (info.accountKey ?? "").trim();
    if (!accountKey) throw new Error("no accountKey discovered");
    summaries = await listCallReportSummaries(tokens, accountKey, since, until);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finishSync(supabase, logId, "failed", {}, { message });
    return {
      ok: false,
      window_start: since.toISOString(),
      window_end: until.toISOString(),
      summaries_listed: 0,
      reports_fetched: 0,
      call_records_upserted: 0,
      leads_upserted: 0,
      errors: 1,
      message,
    };
  }

  // Source attribution: tracking_numbers table (1-to-many) takes priority,
  // legacy lead_sources.goto_number column is the fallback.
  const [{ data: sources }, { data: trackingNums }] = await Promise.all([
    supabase.from("lead_sources").select("id, slug, goto_number"),
    supabase.from("tracking_numbers").select("phone_normalized, lead_source_id"),
  ]);
  const slugToId = new Map((sources ?? []).map((s) => [s.slug, s.id as string]));
  const idToSlug = new Map<string, string>();
  for (const s of sources ?? []) idToSlug.set(s.id as string, s.slug);

  const trackingNumToSource = new Map<string, { id: string; slug: string }>();
  for (const t of trackingNums ?? []) {
    if (t.phone_normalized && t.lead_source_id) {
      trackingNumToSource.set(t.phone_normalized, {
        id: t.lead_source_id,
        slug: idToSlug.get(t.lead_source_id) ?? "",
      });
    }
  }
  for (const s of sources ?? []) {
    const n = normalizePhone(s.goto_number ?? null);
    if (n && !trackingNumToSource.has(n)) {
      trackingNumToSource.set(n, { id: s.id as string, slug: s.slug });
    }
  }

  // Pre-compute parsed summaries; skip ones with no customer phone.
  const parsed = summaries
    .map(parseCallSummary)
    .filter((p) => p.conversationSpaceId)
    // Process oldest-first so first-time-caller detection is correct
    .sort((a, b) => new Date(a.callDate).getTime() - new Date(b.callDate).getTime());

  // First-time-caller pre-load
  const phonesInBatch = new Set<string>();
  for (const p of parsed) {
    if (p.isInbound) {
      const n = normalizePhone(p.customerPhone);
      if (n) phonesInBatch.add(n);
    }
  }
  const knownPhones = new Set<string>();
  if (phonesInBatch.size > 0) {
    const list = [...phonesInBatch];
    for (let i = 0; i < list.length; i += 200) {
      const chunk = list.slice(i, i + 200);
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
  // Capture the FIRST per-row error so the UI / sync log can report something
  // actionable instead of "Failed: unknown error". Subsequent errors are
  // counted but only the first one is surfaced (full diagnosis lives in
  // Vercel function logs if needed).
  let firstError: { phase: "call_record" | "lead"; message: string; external_id: string } | null = null;

  for (const p of parsed) {
    const customerPhoneNorm = normalizePhone(p.customerPhone);
    const trackingNorm = normalizePhone(p.trackingNumber);

    // Source attribution by tracking-number match. Keep GoTo's free-text
    // name in called_number_label (e.g. "TM MAP LISTING NASHVILLE 629-236-3636")
    // — that's what the user sees in GoTo and matches their mental model.
    // Our internal slug is reachable via lead_source_id for normalized
    // identifiers everywhere else.
    let sourceId: string | null = null;
    const trackingLabel: string | null = p.trackingName ?? null;
    if (trackingNorm) {
      const match = trackingNumToSource.get(trackingNorm);
      if (match) sourceId = match.id;
    }
    void slugToId; // reserved for future user-key→id mapping

    let isFirstTime: boolean | null = null;
    if (p.isInbound && customerPhoneNorm) {
      const known =
        knownPhones.has(customerPhoneNorm) || seenInBatch.has(customerPhoneNorm);
      seenInBatch.add(customerPhoneNorm);
      isFirstTime = !known;
    }

    const { error: crErr } = await supabase.from("call_records").upsert(
      {
        source_system: "goto",
        external_id: p.conversationSpaceId,
        caller_phone_raw: p.customerPhone,
        caller_phone_normalized: customerPhoneNorm,
        called_number: trackingNorm,
        called_number_label: trackingLabel,
        call_date: p.callDate,
        duration_sec: p.durationSec,
        direction: p.isInbound ? "inbound" : "outbound",
        call_result: p.callResult,
        tracking_number: trackingNorm,
        lead_source_id: sourceId,
        caller_name: p.customerName,
        is_first_time_caller: isFirstTime,
      },
      { onConflict: "source_system,external_id" },
    );
    if (crErr) {
      errors += 1;
      if (!firstError) {
        firstError = {
          phase: "call_record",
          message: crErr.message,
          external_id: p.conversationSpaceId,
        };
      }
      continue;
    }
    callsUpserted += 1;

    if (p.isInbound && customerPhoneNorm) {
      const [first, ...rest] = (p.customerName ?? "").trim().split(/\s+/);
      const last = rest.join(" ") || null;
      // Use the dedupe RPC — direct `leads.upsert` keyed on
      // (ingestion_source, external_id) ignores the unique constraint on
      // phone_normalized added by the dedupe migration, which causes 23505
      // duplicate-key failures on every repeat caller. The RPC handles dedupe
      // (increment contact_count + last_contact_at on existing row) and skips
      // excluded phones server-side, returning null in that case.
      const { data: leadId, error: leadErr } = await supabase.rpc("upsert_lead_by_phone", {
        p_phone: customerPhoneNorm,
        p_phone_raw: p.customerPhone,
        p_first_name: first || null,
        p_last_name: last,
        p_email: null,
        p_lead_source_id: sourceId,
        p_source_raw: trackingLabel ?? trackingNorm ?? null,
        p_market: null,
        p_lead_date: p.callDate,
        p_ingestion_source: "goto_api",
        p_external_id: p.conversationSpaceId,
        p_raw_data: { ...p } as unknown as Record<string, unknown>,
        p_city: null,
        p_state: null,
        p_zip: null,
        p_call_duration_sec: p.durationSec,
      });
      if (leadErr) {
        errors += 1;
        if (!firstError) {
          firstError = {
            phase: "lead",
            message: leadErr.message,
            external_id: p.conversationSpaceId,
          };
        }
      } else if (leadId) {
        leadsUpserted += 1;
      }
    }
  }

  // Cross-system dedupe: GoTo records that mirror CallRail records (because
  // some GoTo lines forward through CallRail) get flagged as duplicates.
  await dedupeCallRecords(supabase, { sinceHours: 24 * 14 }).catch(() => {
    /* dedupe failure shouldn't fail the sync */
  });

  const status = errors > 0 ? "partial" : "completed";
  await finishSync(
    supabase,
    logId,
    status,
    {
      records_processed: summaries.length,
      records_created: leadsUpserted,
      records_updated: callsUpserted,
      records_errored: errors,
    },
    firstError ? { first_error: firstError } : undefined,
  );

  return {
    ok: errors === 0,
    window_start: since.toISOString(),
    window_end: until.toISOString(),
    summaries_listed: summaries.length,
    reports_fetched: 0,
    call_records_upserted: callsUpserted,
    leads_upserted: leadsUpserted,
    errors,
    endpoint_used: "/call-events-report/v1/report-summaries (account-wide)",
    message: firstError
      ? `${errors} row error${errors === 1 ? "" : "s"}. First (${firstError.phase}): ${firstError.message}`
      : undefined,
  };
}

async function resolveSinceCursor(
  supabase: SupabaseClient,
  until: Date,
): Promise<Date> {
  const { data } = await supabase
    .from("data_sync_log")
    .select("started_at, completed_at")
    .eq("sync_type", "goto_reports_pull")
    .in("status", ["completed", "partial"])
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  let since: Date;
  if (data?.completed_at) {
    since = new Date(data.completed_at);
    since.setMinutes(since.getMinutes() - 5);
  } else {
    since = new Date(until.getTime() - DEFAULT_LOOKBACK_HOURS * 3600 * 1000);
  }
  const cap = new Date(until.getTime() - MAX_WINDOW_DAYS * 86_400 * 1000);
  if (since < cap) since = cap;
  return since;
}
