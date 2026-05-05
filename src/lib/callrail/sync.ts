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
import { dedupeCallRecords } from "@/lib/dedupe/calls";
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

  // Attribution priority:
  //   1. phone in `tracking_numbers` table (1-to-many: many numbers per source)
  //   2. tracking_phone_number matches lead_sources.callrail_number (legacy)
  //   3. company_name → config.name → source_slug (env config)
  //   4. unattributed
  const [{ data: sources }, { data: trackingNums }] = await Promise.all([
    supabase.from("lead_sources").select("id, slug, callrail_number"),
    supabase.from("tracking_numbers").select("phone_normalized, lead_source_id"),
  ]);
  const trackingNumToSource = new Map<string, { id: string }>();
  for (const t of trackingNums ?? []) {
    if (t.phone_normalized && t.lead_source_id) {
      trackingNumToSource.set(t.phone_normalized, { id: t.lead_source_id });
    }
  }
  const slugToSourceId = new Map<string, string>();
  for (const s of sources ?? []) {
    slugToSourceId.set(s.slug, s.id as string);
    const n = normalizePhone(s.callrail_number ?? null);
    if (n && !trackingNumToSource.has(n)) {
      trackingNumToSource.set(n, { id: s.id as string });
    }
  }

  const startDate = formatDateForApi(since);
  const endDate = formatDateForApi(until);

  const allCalls: CallRailCall[] = [];
  const perAccount: SyncCallRailResult["per_account"] = [];

  // Resolve config.name → source_id. config.name can match either a
  // CallRail Account name OR a Company name within an account.
  const nameToSourceId = new Map<string, string | null>();
  for (const config of accounts) {
    if (config.source_slug) {
      nameToSourceId.set(
        config.name.toLowerCase(),
        slugToSourceId.get(config.source_slug) ?? null,
      );
    }
  }

  // Dedupe: collect every (token, accountId) pair from all configs but pull
  // calls only ONCE per unique accountId. When 3 tokens all see the same
  // parent account (because the "3 accounts" are actually 3 Companies under
  // one CallRail Account), this prevents triple-counting.
  const accountToToken = new Map<string, string>();
  for (const config of accounts) {
    try {
      const accountList = await listAccounts(config.token);
      if (accountList.length === 0) {
        perAccount.push({ name: config.name, calls: 0, error: "no accounts visible to token" });
        continue;
      }
      for (const acct of accountList) {
        if (!accountToToken.has(acct.id)) {
          accountToToken.set(acct.id, config.token);
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      perAccount.push({ name: config.name, calls: 0, error: message });
    }
  }

  // Pull calls once per unique account. Request company_name + attribution
  // fields (these names verified against CallRail's error-message field list).
  // Don't include 'referrer' or 'landing_page_url' — those aren't valid.
  const fields = "company_name,company_id,source,source_name,medium,campaign,keywords";
  for (const [accountId, token] of accountToToken.entries()) {
    try {
      const calls = await listCalls(token, accountId, { startDate, endDate, fields });
      for (const c of calls) {
        c._account = { id: accountId, name: "callrail" };
      }
      allCalls.push(...calls);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      perAccount.push({
        name: `account:${accountId}`,
        calls: 0,
        error: message,
      });
    }
  }

  // Group calls by config name (matched against company_name / company_id)
  // for the per-account summary in the UI.
  const callsPerConfig = new Map<string, number>();
  for (const c of allCalls) {
    const cn = (c as unknown as { company_name?: string }).company_name?.toLowerCase();
    if (cn) callsPerConfig.set(cn, (callsPerConfig.get(cn) ?? 0) + 1);
  }
  for (const config of accounts) {
    if (perAccount.find((p) => p.name === config.name)) continue;
    perAccount.push({
      name: config.name,
      calls: callsPerConfig.get(config.name.toLowerCase()) ?? 0,
    });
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

    // Attribution priority:
    //   1. tracking_phone_number matches lead_sources.callrail_number
    //   2. company_name matches a configured config.name (case-insensitive)
    //   3. unattributed
    let sourceId: string | null = null;
    if (trackingNorm && trackingNumToSource.has(trackingNorm)) {
      sourceId = trackingNumToSource.get(trackingNorm)?.id ?? null;
    } else if (businessNorm && trackingNumToSource.has(businessNorm)) {
      sourceId = trackingNumToSource.get(businessNorm)?.id ?? null;
    }
    if (!sourceId) {
      const companyName = (c as unknown as { company_name?: string }).company_name?.toLowerCase();
      if (companyName) sourceId = nameToSourceId.get(companyName) ?? null;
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
        called_number_label:
          (c as unknown as { company_name?: string }).company_name ??
          c._account?.name ??
          null,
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

  // Cross-system dedupe: flag any GoTo record that mirrors a CallRail one
  // (CallRail forwards some calls into GoTo, both systems log it).
  await dedupeCallRecords(supabase, { sinceHours: 24 * 14 }).catch(() => {
    /* dedupe failure shouldn't fail the sync */
  });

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
