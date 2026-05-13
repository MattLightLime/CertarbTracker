/**
 * Account-wide GoTo Connect SMS/MMS sync.
 *
 * Mirrors src/lib/goto/sync-reports.ts (call sync) but writes to text_messages
 * instead of call_records and skips the dedupeCallRecords cross-system step.
 *
 * Upsert key on text_messages: (source_system='goto', external_id=message id).
 * Same external_id our webhook ingest uses (src/lib/messages/ingest.ts), so a
 * message that arrived first via webhook will be updated (not duplicated) by
 * a later sync, and vice versa.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizePhone } from "@/lib/utils/phone";
import { finishSync, startSync } from "@/lib/sync/log";
import { getGotoAccessToken } from "./auth";
import { getGotoUserInfo } from "./calls";
import {
  listGotoMessageSummaries,
  parseMessageSummary,
} from "./messaging";

const MAX_WINDOW_DAYS = 7;
const DEFAULT_LOOKBACK_HOURS = 24;

export interface SyncGotoMessagesResult {
  ok: boolean;
  window_start: string;
  window_end: string;
  messages_listed: number;
  text_messages_upserted: number;
  leads_upserted: number;
  errors: number;
  endpoint_used?: string;
  message?: string;
}

export async function syncGotoMessages(
  supabase: SupabaseClient,
  options: { backfillDays?: number } = {},
): Promise<SyncGotoMessagesResult> {
  const until = new Date();
  const since = options.backfillDays
    ? new Date(until.getTime() - options.backfillDays * 86_400_000)
    : await resolveSinceCursor(supabase, until);

  const logId = await startSync(supabase, {
    sync_type: "goto_messages_pull",
    source_table: "text_messages",
    batch_id: until.toISOString(),
  });

  // ---- Auth + list (network phase) ----------------------------------------
  let listed: Awaited<ReturnType<typeof listGotoMessageSummaries>> = {
    messages: [],
    endpointUsed: "",
    attempts: [],
  };
  try {
    const tokens = await getGotoAccessToken(supabase);
    const info = await getGotoUserInfo(tokens);
    const accountKey = (info.accountKey ?? "").trim();
    if (!accountKey) throw new Error("no accountKey discovered");
    listed = await listGotoMessageSummaries(tokens, accountKey, since, until);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finishSync(supabase, logId, "failed", {}, { message });
    return {
      ok: false,
      window_start: since.toISOString(),
      window_end: until.toISOString(),
      messages_listed: 0,
      text_messages_upserted: 0,
      leads_upserted: 0,
      errors: 1,
      message,
    };
  }

  // ---- Attribution map ----------------------------------------------------
  // tracking_numbers (1-to-many) takes priority; legacy lead_sources.goto_number
  // is the fallback. Matches the call sync's resolution.
  const [{ data: sources }, { data: trackingNums }] = await Promise.all([
    supabase.from("lead_sources").select("id, slug, goto_number"),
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
    const n = normalizePhone(s.goto_number ?? null);
    if (n && !trackingNumToSource.has(n)) {
      trackingNumToSource.set(n, { id: s.id as string, label: s.slug });
    }
  }

  // ---- Parse + process ----------------------------------------------------
  const parsed = listed.messages
    .map(parseMessageSummary)
    .filter((p): p is NonNullable<typeof p> => !!p)
    .sort((a, b) => new Date(a.messageDate).getTime() - new Date(b.messageDate).getTime());

  let textsUpserted = 0;
  let leadsUpserted = 0;
  let errors = 0;
  let firstError:
    | { phase: "text_message" | "lead"; message: string; external_id: string }
    | null = null;

  for (const p of parsed) {
    const contactNorm = normalizePhone(p.contactPhone);
    const trackingNorm = normalizePhone(p.trackingNumber);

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
        source_system: "goto",
        external_id: p.externalId,
        direction: p.direction,
        contact_phone_raw: p.contactPhone,
        contact_phone_normalized: contactNorm,
        contact_name: p.contactName,
        tracking_number: trackingNorm,
        tracking_number_label: trackingLabel,
        body: p.body,
        media_urls: p.mediaUrls,
        message_date: p.messageDate,
        lead_source_id: sourceId,
        raw_payload: p as unknown as Record<string, unknown>,
      },
      { onConflict: "source_system,external_id" },
    );
    if (tmErr) {
      errors += 1;
      if (!firstError) {
        firstError = { phase: "text_message", message: tmErr.message, external_id: p.externalId };
      }
      continue;
    }
    textsUpserted += 1;

    // Inbound: upsert a lead via the dedupe RPC (matches webhook + call sync).
    if (p.direction === "inbound" && contactNorm) {
      const [first, ...rest] = (p.contactName ?? "").trim().split(/\s+/);
      const last = rest.join(" ") || null;
      const { data: leadId, error: leadErr } = await supabase.rpc("upsert_lead_by_phone", {
        p_phone: contactNorm,
        p_phone_raw: p.contactPhone,
        p_first_name: first || null,
        p_last_name: last,
        p_email: null,
        p_lead_source_id: sourceId,
        p_source_raw: trackingLabel ?? trackingNorm ?? null,
        p_market: null,
        p_lead_date: p.messageDate,
        p_ingestion_source: "goto_sms",
        p_external_id: p.externalId,
        p_raw_data: p as unknown as Record<string, unknown>,
        p_city: null,
        p_state: null,
        p_zip: null,
        p_call_duration_sec: null,
      });
      if (leadErr) {
        errors += 1;
        if (!firstError) {
          firstError = { phase: "lead", message: leadErr.message, external_id: p.externalId };
        }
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
      records_processed: listed.messages.length,
      records_created: leadsUpserted,
      records_updated: textsUpserted,
      records_errored: errors,
    },
    firstError ? { first_error: firstError, attempts: listed.attempts } : { attempts: listed.attempts },
  );

  return {
    ok: errors === 0,
    window_start: since.toISOString(),
    window_end: until.toISOString(),
    messages_listed: listed.messages.length,
    text_messages_upserted: textsUpserted,
    leads_upserted: leadsUpserted,
    errors,
    endpoint_used: listed.endpointUsed,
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
    .eq("sync_type", "goto_messages_pull")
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
