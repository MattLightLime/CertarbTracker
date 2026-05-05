/**
 * Account-wide GoTo call sync via the Call Events Report API.
 *
 * Unlike the per-user /call-history/v1/calls path (which only returns calls
 * answered by the authenticated user), this approach lists every call in
 * the account via /call-events-report/v1/report-summaries, then fetches
 * full participant detail for each. Captures queue-routed calls, AI
 * receptionist calls, and missed calls.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizePhone } from "@/lib/utils/phone";
import { finishSync, startSync } from "@/lib/sync/log";
import { getGotoAccessToken } from "./auth";
import { getGotoUserInfo } from "./calls";
import {
  deriveCallResult,
  fetchCallReport,
  findAnsweringParticipant,
  findExternalParticipant,
  listCallReportSummaries,
  type CallReport,
} from "./reports";

const MAX_WINDOW_DAYS = 7;
const DEFAULT_LOOKBACK_HOURS = 6;
const FETCH_CONCURRENCY = 8;

export interface SyncGotoReportsResult {
  ok: boolean;
  window_start: string;
  window_end: string;
  summaries_listed: number;
  reports_fetched: number;
  call_records_upserted: number;
  leads_upserted: number;
  errors: number;
  endpoint_used?: string;
  message?: string;
}

export async function syncGotoCallReports(
  supabase: SupabaseClient,
): Promise<SyncGotoReportsResult> {
  const until = new Date();
  const since = await resolveSinceCursor(supabase, until);

  const logId = await startSync(supabase, {
    sync_type: "goto_reports_pull",
    source_table: "call_records",
    batch_id: until.toISOString(),
  });

  let summaries: { conversationSpaceId: string }[] = [];
  let reports: Array<{ id: string; report: CallReport | null }> = [];

  try {
    const tokens = await getGotoAccessToken(supabase);
    const info = await getGotoUserInfo(tokens);
    const accountKey = (info.accountKey ?? "").trim();
    if (!accountKey) {
      throw new Error("no accountKey discovered");
    }

    summaries = await listCallReportSummaries(tokens, accountKey, since, until);

    // Skip already-imported calls (idempotency optimization — avoids re-fetching
    // full reports for conversations we already have).
    const ids = summaries.map((s) => s.conversationSpaceId).filter(Boolean);
    const existingIds = new Set<string>();
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      const { data } = await supabase
        .from("call_records")
        .select("external_id")
        .eq("source_system", "goto")
        .in("external_id", chunk);
      for (const r of data ?? []) existingIds.add(r.external_id);
    }
    const newIds = ids.filter((id) => !existingIds.has(id));

    // Fetch full reports concurrently (capped).
    for (let i = 0; i < newIds.length; i += FETCH_CONCURRENCY) {
      const batch = newIds.slice(i, i + FETCH_CONCURRENCY);
      const results = await Promise.all(
        batch.map(async (id) => {
          try {
            return { id, report: await fetchCallReport(tokens, id) };
          } catch {
            return { id, report: null };
          }
        }),
      );
      reports.push(...results);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finishSync(supabase, logId, "failed", {}, { message });
    return {
      ok: false,
      window_start: since.toISOString(),
      window_end: until.toISOString(),
      summaries_listed: summaries.length,
      reports_fetched: 0,
      call_records_upserted: 0,
      leads_upserted: 0,
      errors: 1,
      message,
    };
  }

  // Process reports → upsert
  const { data: sources } = await supabase
    .from("lead_sources")
    .select("id, slug, goto_number");
  const slugToId = new Map((sources ?? []).map((s) => [s.slug, s.id as string]));
  const trackingNumToSource = new Map<string, { id: string; slug: string }>();
  for (const s of sources ?? []) {
    const n = normalizePhone(s.goto_number ?? null);
    if (n) trackingNumToSource.set(n, { id: s.id as string, slug: s.slug });
  }

  // First-time-caller pre-load
  const phonesInBatch = new Set<string>();
  for (const { report } of reports) {
    if (!report) continue;
    const ext = findExternalParticipant(report);
    const phone = normalizePhone(ext?.phoneNumber ?? null);
    if (phone) phonesInBatch.add(phone);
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

  // Process oldest-first so first-time detection is correct
  reports.sort((a, b) => {
    const aT = a.report?.callCreated ? new Date(a.report.callCreated).getTime() : 0;
    const bT = b.report?.callCreated ? new Date(b.report.callCreated).getTime() : 0;
    return aT - bT;
  });

  let callsUpserted = 0;
  let leadsUpserted = 0;
  let errors = 0;

  for (const { id, report } of reports) {
    if (!report) continue;

    const direction = (report.direction ?? "").toUpperCase();
    const isInbound = direction === "INBOUND";

    const external = findExternalParticipant(report);
    const externalRaw = external?.phoneNumber ?? null;
    const externalNorm = normalizePhone(externalRaw);

    const externalName =
      external?.displayName ??
      external?.name ??
      null;

    const answerer = findAnsweringParticipant(report);
    const answeredByName = (answerer?.displayName ?? answerer?.name) ?? null;
    const answeredByExt = answerer?.type?.extensionNumber ?? null;

    // Tracking-number match. Look across every participant for a goto_number.
    let sourceId: string | null = null;
    let trackingNorm: string | null = null;
    let trackingLabel: string | null = null;
    for (const p of report.participants ?? []) {
      const n = normalizePhone(p.phoneNumber ?? null);
      if (!n) continue;
      const match = trackingNumToSource.get(n);
      if (match) {
        sourceId = match.id;
        trackingNorm = n;
        trackingLabel = match.slug;
        break;
      }
    }

    const callDate = report.callCreated ?? new Date().toISOString();
    const durationMs =
      report.callEnded && report.callCreated
        ? new Date(report.callEnded).getTime() - new Date(report.callCreated).getTime()
        : null;
    const durationSec = durationMs !== null ? Math.round(durationMs / 1000) : null;

    let isFirstTime: boolean | null = null;
    if (isInbound && externalNorm) {
      const known = knownPhones.has(externalNorm) || seenInBatch.has(externalNorm);
      seenInBatch.add(externalNorm);
      isFirstTime = !known;
    }

    const { error: crErr } = await supabase.from("call_records").upsert(
      {
        source_system: "goto",
        external_id: id,
        caller_phone_raw: externalRaw,
        caller_phone_normalized: externalNorm,
        called_number: trackingNorm,
        called_number_label: trackingLabel,
        call_date: callDate,
        duration_sec: durationSec,
        direction: isInbound ? "inbound" : "outbound",
        call_result: deriveCallResult(report),
        tracking_number: trackingNorm,
        lead_source_id: sourceId,
        caller_name: externalName,
        answered_by_name: answeredByName,
        answered_by_extension: answeredByExt,
        is_first_time_caller: isFirstTime,
      },
      { onConflict: "source_system,external_id" },
    );
    if (crErr) {
      errors += 1;
      continue;
    }
    callsUpserted += 1;

    if (isInbound && externalNorm) {
      const [first, ...rest] = (externalName ?? "").trim().split(/\s+/);
      const last = rest.join(" ") || null;
      const { error: leadErr } = await supabase.from("leads").upsert(
        {
          first_name: first || null,
          last_name: last,
          phone_normalized: externalNorm,
          phone_raw: externalRaw,
          lead_source_id: sourceId,
          source_raw: trackingLabel ?? trackingNorm ?? null,
          status: "new",
          lead_date: callDate,
          ingestion_source: "goto_api",
          external_id: id,
          raw_data: report as unknown as Record<string, unknown>,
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
    records_processed: summaries.length,
    records_created: leadsUpserted,
    records_updated: callsUpserted,
    records_errored: errors,
  });

  return {
    ok: errors === 0,
    window_start: since.toISOString(),
    window_end: until.toISOString(),
    summaries_listed: summaries.length,
    reports_fetched: reports.length,
    call_records_upserted: callsUpserted,
    leads_upserted: leadsUpserted,
    errors,
    endpoint_used: "/call-events-report/v1 (account-wide)",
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
