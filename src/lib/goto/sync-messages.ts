/**
 * Account-wide GoTo Connect SMS/MMS sync — via the message-reports BFF.
 *
 * This is the path that actually works. The per-line /messaging/v1 read API
 * 403s for lines the token-user doesn't own, and the webhook channel never
 * delivers. The message-reports BFF (src/lib/goto/message-reports.ts) is
 * ORG-scoped — one paginated query returns every message across every line,
 * exactly like the call-events report powers the call sync.
 *
 * Writes to text_messages, keyed (source_system='goto', external_id=message
 * id). Inbound rows also upsert a lead via upsert_lead_by_phone, same as the
 * call sync. Note: the reports query returns message metadata, not body text
 * — `body` is left null.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizePhone } from "@/lib/utils/phone";
import { finishSync, startSync } from "@/lib/sync/log";
import { getGotoAccessToken } from "./auth";
import { getGotoUserInfo } from "./calls";
import {
  fetchMessageReportsPage,
  parseMessageReportItem,
  type MessageReportItem,
} from "./message-reports";

const MAX_WINDOW_DAYS = 30;
const DEFAULT_LOOKBACK_HOURS = 48;
const PAGE_SIZE = 100;
const MAX_PAGES = 200;

// Org id (pbx id) for the x-jive-organization-id header. Derived from
// getGotoUserInfo().organizationKey; this is the fallback from the DevTools
// capture in case the identity endpoint doesn't surface it.
const KNOWN_ORG_ID_FALLBACK = "a45c2deb-e9c3-45ac-9991-aceab930c6c6";

export interface SyncGotoMessagesResult {
  ok: boolean;
  window_start: string;
  window_end: string;
  reports_listed: number;
  text_messages_upserted: number;
  leads_upserted: number;
  errors: number;
  message?: string;
  /** First raw item from the BFF — lets us verify field shapes on run 1. */
  sample_item?: MessageReportItem;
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

  // ---- Auth + paginated fetch from the BFF --------------------------------
  const items: MessageReportItem[] = [];
  try {
    const tokens = await getGotoAccessToken(supabase);
    const info = await getGotoUserInfo(tokens);
    const orgId = (info.organizationKey ?? "").trim() || KNOWN_ORG_ID_FALLBACK;

    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await fetchMessageReportsPage(tokens, orgId, since, until, page, PAGE_SIZE);
      items.push(...res.items);
      if (res.items.length < PAGE_SIZE) break;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finishSync(supabase, logId, "failed", {}, { message });
    return {
      ok: false,
      window_start: since.toISOString(),
      window_end: until.toISOString(),
      reports_listed: 0,
      text_messages_upserted: 0,
      leads_upserted: 0,
      errors: 1,
      message,
    };
  }

  // ---- Attribution map: tracking_numbers + lead_sources.goto_number -------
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

  // ---- Process oldest-first so first-time-caller logic in the RPC holds ----
  const ordered = [...items].sort((a, b) => {
    const ta = a.date ? new Date(a.date).getTime() : 0;
    const tb = b.date ? new Date(b.date).getTime() : 0;
    return ta - tb;
  });

  let textsUpserted = 0;
  let leadsUpserted = 0;
  let errors = 0;
  let firstError:
    | { phase: "text_message" | "lead"; message: string; external_id: string }
    | null = null;

  for (const item of ordered) {
    const p = parseMessageReportItem(item);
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
        contact_name: null, // reports query carries no customer name
        tracking_number: trackingNorm,
        tracking_number_label: trackingLabel,
        body: null, // reports query carries no body text
        media_urls: null,
        message_date: p.messageDate,
        lead_source_id: sourceId,
        raw_payload: item as unknown as Record<string, unknown>,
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
      const { data: leadId, error: leadErr } = await supabase.rpc("upsert_lead_by_phone", {
        p_phone: contactNorm,
        p_phone_raw: p.contactPhone,
        p_first_name: null,
        p_last_name: null,
        p_email: null,
        p_lead_source_id: sourceId,
        p_source_raw: trackingLabel ?? trackingNorm ?? null,
        p_market: null,
        p_lead_date: p.messageDate,
        p_ingestion_source: "goto_sms",
        p_external_id: p.externalId,
        p_raw_data: item as unknown as Record<string, unknown>,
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
      records_processed: items.length,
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
    reports_listed: items.length,
    text_messages_upserted: textsUpserted,
    leads_upserted: leadsUpserted,
    errors,
    message: firstError
      ? `${errors} row error${errors === 1 ? "" : "s"}. First (${firstError.phase}): ${firstError.message}`
      : undefined,
    sample_item: items[0],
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
