/**
 * CallRail multi-account TEXT sync — mirrors syncCallRailCalls but writes to
 * text_messages instead of call_records. Each text-message conversation
 * carries a nested `messages` array (the full thread); we flatten that to one
 * text_messages row per message, idempotent on (source_system='callrail',
 * external_id=<message id or conversationId:created_at>).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizePhone } from "@/lib/utils/phone";
import { finishSync, startSync } from "@/lib/sync/log";
import {
  formatDateForApi,
  listAccounts,
  listTextMessages,
  loadCallRailAccounts,
  type CallRailTextConversation,
  type CallRailTextMessage,
} from "./client";

const MAX_WINDOW_DAYS = 90;
const DEFAULT_LOOKBACK_HOURS = 6;

export interface SyncCallRailTextsResult {
  ok: boolean;
  window_start: string;
  window_end: string;
  accounts_processed: number;
  conversations_pulled: number;
  messages_pulled: number;
  text_messages_upserted: number;
  leads_upserted: number;
  errors: number;
  per_account?: Array<{ name: string; account_id?: string; conversations: number; error?: string }>;
  message?: string;
  sample_conversation?: CallRailTextConversation;
}

export async function syncCallRailTexts(
  supabase: SupabaseClient,
  options: { backfillDays?: number } = {},
): Promise<SyncCallRailTextsResult> {
  const accounts = loadCallRailAccounts();
  const until = new Date();
  const since = options.backfillDays
    ? new Date(until.getTime() - options.backfillDays * 86_400_000)
    : await resolveSinceCursor(supabase, until);

  const logId = await startSync(supabase, {
    sync_type: "callrail_texts_pull",
    source_table: "text_messages",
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
      conversations_pulled: 0,
      messages_pulled: 0,
      text_messages_upserted: 0,
      leads_upserted: 0,
      errors: 1,
      message,
    };
  }

  // Attribution map — same as the call sync.
  const [{ data: sources }, { data: trackingNums }] = await Promise.all([
    supabase.from("lead_sources").select("id, slug, callrail_number"),
    supabase.from("tracking_numbers").select("phone_normalized, lead_source_id, label"),
  ]);
  const idToSlug = new Map<string, string>();
  for (const s of sources ?? []) idToSlug.set(s.id as string, s.slug);

  type Attribution = { id: string; label: string | null };
  const trackingNumToSource = new Map<string, Attribution>();
  for (const t of trackingNums ?? []) {
    if (t.phone_normalized && t.lead_source_id) {
      trackingNumToSource.set(t.phone_normalized, {
        id: t.lead_source_id,
        label: t.label ?? idToSlug.get(t.lead_source_id) ?? null,
      });
    }
  }
  for (const s of sources ?? []) {
    const n = normalizePhone(s.callrail_number ?? null);
    if (n && !trackingNumToSource.has(n)) {
      trackingNumToSource.set(n, { id: s.id as string, label: s.slug });
    }
  }

  const startDate = formatDateForApi(since);
  const endDate = formatDateForApi(until);

  // Account discovery + dedup — many configs may see the same account.
  const accountToToken = new Map<string, string>();
  const perAccount: NonNullable<SyncCallRailTextsResult["per_account"]> = [];
  for (const config of accounts) {
    try {
      const accountList = await listAccounts(config.token);
      if (accountList.length === 0) {
        perAccount.push({ name: config.name, conversations: 0, error: "no accounts visible to token" });
        continue;
      }
      for (const acct of accountList) {
        if (!accountToToken.has(acct.id)) accountToToken.set(acct.id, config.token);
      }
    } catch (err) {
      perAccount.push({
        name: config.name,
        conversations: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Fetch conversations once per unique account.
  const allConversations: CallRailTextConversation[] = [];
  for (const [accountId, token] of accountToToken.entries()) {
    try {
      const convos = await listTextMessages(token, accountId, { startDate, endDate });
      for (const c of convos) c._account = { id: accountId, name: "callrail" };
      allConversations.push(...convos);
    } catch (err) {
      perAccount.push({
        name: `account:${accountId}`,
        account_id: accountId,
        conversations: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Flatten conversations → individual messages, ordered oldest-first.
  type FlatMessage = {
    convo: CallRailTextConversation;
    msg: CallRailTextMessage;
    msgDate: Date;
  };
  const flat: FlatMessage[] = [];
  for (const convo of allConversations) {
    const msgs = convo.messages ?? [];
    if (msgs.length === 0) {
      // No nested messages — synthesize one row from the conversation summary
      // (recent_message + last_message_at). Better than dropping the row;
      // raw_payload retains the full conversation for later.
      flat.push({
        convo,
        msg: {
          id: undefined,
          direction: "incoming",
          content: convo.recent_message ?? null,
          created_at: convo.last_message_at,
        },
        msgDate: new Date(convo.last_message_at ?? Date.now()),
      });
      continue;
    }
    for (const msg of msgs) {
      flat.push({
        convo,
        msg,
        msgDate: msg.created_at ? new Date(msg.created_at) : new Date(0),
      });
    }
  }
  flat.sort((a, b) => a.msgDate.getTime() - b.msgDate.getTime());

  let textsUpserted = 0;
  let leadsUpserted = 0;
  let errors = 0;
  let firstError:
    | { phase: "text_message" | "lead"; message: string; external_id: string }
    | null = null;

  for (const { convo, msg, msgDate } of flat) {
    const customerRaw = convo.customer_phone_number ?? null;
    const customerNorm = normalizePhone(customerRaw);

    // Tracking number: try every plausible field CallRail might use.
    const trackingRaw =
      convo.tracking_phone_number ??
      convo.formatted_tracking_number ??
      convo.formatted_current_tracker_number ??
      convo.formatted_initial_tracker_number ??
      null;
    const trackingNorm = normalizePhone(trackingRaw);

    const direction = String(msg.direction ?? "").toLowerCase() === "outgoing" ? "outbound" : "inbound";

    // CallRail messages may or may not carry their own id. Synthesize a stable
    // id from the conversation + timestamp when absent so the upsert remains
    // idempotent.
    const externalId = msg.id
      ? String(msg.id)
      : `${convo.id}:${msg.created_at ?? msgDate.toISOString()}`;

    let sourceId: string | null = null;
    let trackingLabel: string | null = null;
    if (trackingNorm) {
      const match = trackingNumToSource.get(trackingNorm);
      if (match) {
        sourceId = match.id;
        trackingLabel = match.label;
      }
    }

    const { error: tmErr } = await supabase.from("text_messages").upsert(
      {
        source_system: "callrail",
        external_id: externalId,
        direction,
        contact_phone_raw: customerRaw,
        contact_phone_normalized: customerNorm,
        contact_name: convo.customer_name ?? null,
        tracking_number: trackingNorm,
        tracking_number_label: trackingLabel,
        body: msg.content ?? null,
        media_urls: null,
        message_date: msgDate.toISOString(),
        lead_source_id: sourceId,
        raw_payload: { convo, msg } as unknown as Record<string, unknown>,
      },
      { onConflict: "source_system,external_id" },
    );
    if (tmErr) {
      errors += 1;
      if (!firstError) firstError = { phase: "text_message", message: tmErr.message, external_id: externalId };
      continue;
    }
    textsUpserted += 1;

    // Inbound: upsert a lead via the dedupe RPC, same as the call sync.
    if (direction === "inbound" && customerNorm) {
      const callerName = convo.customer_name ?? "";
      const [first, ...rest] = callerName.trim().split(/\s+/);
      const last = rest.join(" ") || null;
      const { data: leadId, error: leadErr } = await supabase.rpc("upsert_lead_by_phone", {
        p_phone: customerNorm,
        p_phone_raw: customerRaw,
        p_first_name: first || null,
        p_last_name: last,
        p_email: null,
        p_lead_source_id: sourceId,
        p_source_raw: trackingLabel ?? trackingNorm ?? null,
        p_market: null,
        p_lead_date: msgDate.toISOString(),
        p_ingestion_source: "callrail_sms",
        p_external_id: externalId,
        p_raw_data: { convo, msg } as unknown as Record<string, unknown>,
        p_city: null,
        p_state: null,
        p_zip: null,
        p_call_duration_sec: null,
      });
      if (leadErr) {
        errors += 1;
        if (!firstError) firstError = { phase: "lead", message: leadErr.message, external_id: externalId };
      } else if (leadId) {
        leadsUpserted += 1;
      }
    }
  }

  const status = errors > 0 ? "partial" : "completed";
  await finishSync(
    supabase,
    logId,
    status,
    {
      records_processed: flat.length,
      records_created: leadsUpserted,
      records_updated: textsUpserted,
      records_errored: errors,
    },
    firstError ? { first_error: firstError } : undefined,
  );

  return {
    ok: errors === 0,
    window_start: since.toISOString(),
    window_end: until.toISOString(),
    accounts_processed: accountToToken.size,
    conversations_pulled: allConversations.length,
    messages_pulled: flat.length,
    text_messages_upserted: textsUpserted,
    leads_upserted: leadsUpserted,
    errors,
    per_account: perAccount,
    message: firstError
      ? `${errors} row error${errors === 1 ? "" : "s"}. First (${firstError.phase}): ${firstError.message}`
      : undefined,
    sample_conversation: allConversations[0],
  };
}

async function resolveSinceCursor(supabase: SupabaseClient, until: Date): Promise<Date> {
  const { data } = await supabase
    .from("data_sync_log")
    .select("started_at, completed_at")
    .eq("sync_type", "callrail_texts_pull")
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
