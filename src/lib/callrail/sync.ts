/**
 * CallRail multi-account call sync.
 *
 * For each configured account token:
 *   1. Discover account_id via GET /a.json
 *   2. List calls in the time window across all companies
 *   3. Map each call's tracking_phone_number to a lead_source via
 *      lead_sources.callrail_number
 *   4. Upsert call_records (keyed on source_system='callrail' + external_id)
 *      and leads (keyed on ingestion_source='callrail' + external_id)
 *
 * Idempotent: re-running over an overlapping window is safe.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizePhone } from "@/lib/utils/phone";
import { finishSync, startSync } from "@/lib/sync/log";
import {
  formatDateForApi,
  listAccounts,
  listCalls,
  loadCallRailAccounts,
  type CallRailCall,
} from "./client";

const MAX_WINDOW_DAYS = 90;
const DEFAULT_LOOKBACK_HOURS = 6;

export interface SyncCallRailResult {
  ok: boolean;
  window_start: string;
  window_end: string;
  accounts_processed: number;
  calls_pulled: number;
  call_records_upserted: number;
  leads_upserted: number;
  errors: number;
  per_account?: Array<{
    name: string;
    account_id?: string;
    calls: number;
    error?: string;
  }>;
  message?: string;
}

export async function syncCallRailCalls(
  supabase: SupabaseClient,
  options: { backfillDays?: number } = {},
): Promise<SyncCallRailResult> {
  const accounts = loadCallRailAccounts();
  const until = new Date();
  const since = options.backfillDays
    ? new Date(until.getTime() - options.backfillDays * 86_400_000)
    : await resolveSinceCursor(supabase, until);

  const logId = await startSync(supabase, {
    sync_type: "callrail_pull",
    source_table: "call_records",
    batch_id: until.toISOString(),
  });

  if (accounts.length === 0) {
    const message =
      "No CallRail accounts configured. Set CALLRAIL_API_TOKENS env var to a JSON array of {name, token}.";
    await finishSync(supabase, logId, "failed", {}, { message });
    return {
      ok: false,
      window_start: since.toISOString(),
      window_end: until.toISOString(),
      accounts_processed: 0,
      calls_pulled: 0,
      call_records_upserted: 0,
      leads_upserted: 0,
      errors: 1,
      message,
    };
  }

  // Pre-load lead sources. We attribute calls in this priority order:
  //   1. tracking_phone_number matches a lead_sources.callrail_number
  //   2. configured source_slug on the account itself (CALLRAIL_API_TOKENS)
  // This way one account can have multiple tracking numbers each going to
  // different sources, but most accounts are single-source and just inherit
  // from the account-level slug.
  const { data: sources } = await supabase
    .from("lead_sources")
    .select("id, slug, callrail_number");
  const trackingNumToSource = new Map<string, { id: string; slug: string }>();
  const slugToSourceId = new Map<string, string>();
  for (const s of sources ?? []) {
    slugToSourceId.set(s.slug, s.id as string);
    const n = normalizePhone(s.callrail_number ?? null);
    if (n) trackingNumToSource.set(n, { id: s.id as string, slug: s.slug });
  }

  const startDate = formatDateForApi(since);
  const endDate = formatDateForApi(until);

  const allCalls: CallRailCall[] = [];
  const perAccount: SyncCallRailResult["per_account"] = [];

  // Resolve the account-level fallback source_id for each config.
  const accountFallbackSourceId = new Map<string, string | null>();
  for (const config of accounts) {
    if (config.source_slug) {
      accountFallbackSourceId.set(
        config.name,
        slugToSourceId.get(config.source_slug) ?? null,
      );
    } else {
      accountFallbackSourceId.set(config.name, null);
    }
  }

  for (const config of accounts) {
    try {
      const accountList = await listAccounts(config.token);
      if (accountList.length === 0) {
        perAccount.push({ name: config.name, calls: 0, error: "no accounts visible to token" });
        continue;
      }
      let totalCalls = 0;
      for (const acct of accountList) {
        const calls = await listCalls(config.token, acct.id, {
          startDate,
          endDate,
          fields: "campaign,source,medium,keywords,utm_source,utm_medium,utm_campaign,utm_term,utm_content,landing_page_url,referrer,referrer_domain,source_name,agent_email",
        });
        for (const c of calls) {
          c._account = { id: acct.id, name: config.name };
        }
        allCalls.push(...calls);
        totalCalls += calls.length;
      }
      perAccount.push({
        name: config.name,
        account_id: accountList[0]?.id,
        calls: totalCalls,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      perAccount.push({ name: config.name, calls: 0, error: message });
    }
  }

  // First-time-caller pre-load
  const phonesInBatch = new Set<string>();
  for (const c of allCalls) {
    if (c.direction === "inbound") {
      const n = normalizePhone(c.customer_phone_number);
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

  // Process oldest-first
  allCalls.sort(
    (a, b) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime(),
  );

  let callsUpserted = 0;
  let leadsUpserted = 0;
  let errors = 0;

  for (const c of allCalls) {
    const callerNorm = normalizePhone(c.customer_phone_number);
    const trackingNorm = normalizePhone(c.tracking_phone_number);
    const businessNorm = normalizePhone(c.business_phone_number);

    // Attribution priority: per-tracker callrail_number match → per-account
    // source_slug fallback → null (unattributed).
    let sourceId: string | null = null;
    if (trackingNorm && trackingNumToSource.has(trackingNorm)) {
      sourceId = trackingNumToSource.get(trackingNorm)?.id ?? null;
    } else if (businessNorm && trackingNumToSource.has(businessNorm)) {
      sourceId = trackingNumToSource.get(businessNorm)?.id ?? null;
    }
    if (!sourceId && c._account) {
      sourceId = accountFallbackSourceId.get(c._account.name) ?? null;
    }

    const isInbound = c.direction === "inbound";
    let callResult: "answered" | "missed" | "voicemail" = "missed";
    if (c.voicemail) callResult = "voicemail";
    else if (c.answered) callResult = "answered";

    let isFirstTime: boolean | null = null;
    if (isInbound && callerNorm) {
      const known = knownPhones.has(callerNorm) || seenInBatch.has(callerNorm);
      seenInBatch.add(callerNorm);
      isFirstTime = !known;
    }

    const { error: crErr } = await supabase.from("call_records").upsert(
      {
        source_system: "callrail",
        external_id: c.id,
        caller_phone_raw: c.customer_phone_number,
        caller_phone_normalized: callerNorm,
        called_number: trackingNorm,
        called_number_label: c._account?.name ?? null,
        call_date: c.start_time,
        duration_sec: c.duration,
        direction: c.direction,
        call_result: callResult,
        recording_url: c.recording,
        tracking_number: trackingNorm,
        lead_source_id: sourceId,
        caller_name: c.customer_name,
        caller_city: c.customer_city,
        caller_state: c.customer_state,
        campaign: c.campaign ?? c.utm_campaign ?? null,
        ad_group: null,
        search_keyword: c.keywords ?? c.utm_term ?? null,
        is_first_time_caller: isFirstTime,
      },
      { onConflict: "source_system,external_id" },
    );
    if (crErr) {
      errors += 1;
      continue;
    }
    callsUpserted += 1;

    if (isInbound && callerNorm) {
      const callerName = c.customer_name ?? "";
      const [first, ...rest] = callerName.trim().split(/\s+/);
      const last = rest.join(" ") || null;
      const { error: leadErr } = await supabase.from("leads").upsert(
        {
          first_name: first || null,
          last_name: last,
          phone_normalized: callerNorm,
          phone_raw: c.customer_phone_number,
          lead_source_id: sourceId,
          source_raw: c.source_name ?? c.source ?? c.campaign ?? null,
          status: "new",
          lead_date: c.start_time,
          ingestion_source: "callrail",
          external_id: c.id,
          raw_data: c as unknown as Record<string, unknown>,
          city: c.customer_city,
          state: c.customer_state,
          call_duration_sec: c.duration,
        },
        { onConflict: "ingestion_source,external_id" },
      );
      if (leadErr) errors += 1;
      else leadsUpserted += 1;
    }
  }

  const status = errors > 0 ? "partial" : "completed";
  await finishSync(supabase, logId, status, {
    records_processed: allCalls.length,
    records_created: leadsUpserted,
    records_updated: callsUpserted,
    records_errored: errors,
  });

  return {
    ok: errors === 0,
    window_start: since.toISOString(),
    window_end: until.toISOString(),
    accounts_processed: accounts.length,
    calls_pulled: allCalls.length,
    call_records_upserted: callsUpserted,
    leads_upserted: leadsUpserted,
    errors,
    per_account: perAccount,
  };
}

async function resolveSinceCursor(
  supabase: SupabaseClient,
  until: Date,
): Promise<Date> {
  const { data } = await supabase
    .from("data_sync_log")
    .select("started_at, completed_at")
    .eq("sync_type", "callrail_pull")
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
