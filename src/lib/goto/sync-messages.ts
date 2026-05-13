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
  listGotoMessages,
  parseMessageSummary,
} from "./messaging";

const MAX_WINDOW_DAYS = 7;
const DEFAULT_LOOKBACK_HOURS = 24;

export interface SyncGotoMessagesResult {
  ok: boolean;
  window_start: string;
  window_end: string;
  owner_phones: number;
  known_contacts: number;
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

  // ---- Discover our owner phones + known contact phones ------------------
  // The /messaging/v1/messages endpoint is conversation-scoped: every request
  // needs ownerPhoneNumber (one of ours) + contactPhoneNumbers (who we're
  // talking to). So we gather BOTH sides up front, then iterate.
  const [ownerPhones, contactPhones] = await Promise.all([
    loadOwnerPhones(supabase),
    loadKnownContactPhones(supabase),
  ]);

  if (ownerPhones.length === 0) {
    const message =
      "No GoTo owner phones configured. Set lead_sources.goto_number for the relevant source(s), or add rows to tracking_numbers.";
    await finishSync(supabase, logId, "failed", {}, { message });
    return {
      ok: false,
      window_start: since.toISOString(),
      window_end: until.toISOString(),
      owner_phones: 0,
      known_contacts: contactPhones.length,
      messages_listed: 0,
      text_messages_upserted: 0,
      leads_upserted: 0,
      errors: 1,
      message,
    };
  }

  // ---- Auth + list (network phase) ----------------------------------------
  let listed: Awaited<ReturnType<typeof listGotoMessages>> = {
    messages: [],
    endpointUsed: "",
    attempts: [],
    shapeSample: null,
  };
  try {
    const tokens = await getGotoAccessToken(supabase);
    const info = await getGotoUserInfo(tokens);
    const accountKey = (info.accountKey ?? "").trim();
    if (!accountKey) throw new Error("no accountKey discovered");
    listed = await listGotoMessages(
      tokens,
      accountKey,
      ownerPhones,
      contactPhones,
      since,
      until,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finishSync(supabase, logId, "failed", {}, { message });
    return {
      ok: false,
      window_start: since.toISOString(),
      window_end: until.toISOString(),
      owner_phones: ownerPhones.length,
      known_contacts: contactPhones.length,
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
    {
      ...(firstError ? { first_error: firstError } : {}),
      shape_sample: listed.shapeSample,
      attempts_summary: summarizeAttempts(listed.attempts),
    },
  );

  // When zero messages come back, ALWAYS surface what happened so we can
  // tell apart: (a) every request 4xx'd silently, (b) responses came back
  // 200 but with field names we don't parse, (c) the API legitimately had
  // no messages in window.
  let zeroResultHint: string | undefined;
  if (errors === 0 && listed.messages.length === 0) {
    const summary = summarizeAttempts(listed.attempts);
    const statusStr = Object.entries(summary.by_status)
      .map(([k, v]) => `${v}×${k}`)
      .join(", ");
    const parts = [
      `Got 0 messages from ${summary.total} request${summary.total === 1 ? "" : "s"} (statuses: ${statusStr || "none"}).`,
    ];
    if (listed.shapeSample) {
      const s = listed.shapeSample;
      parts.push(
        `First 200 response: top-level keys [${s.topLevelKeys.join(", ")}]` +
          (s.firstItemKeys ? `, first item keys [${s.firstItemKeys.join(", ")}]` : `, no array field found`) +
          `. Snippet: ${s.rawSnippet.slice(0, 200)}`,
      );
    } else {
      // No 200 response anywhere — find the first non-200 attempt's body snippet.
      const failed = listed.attempts.find((a) => a.status !== 200);
      if (failed) {
        parts.push(
          `No 2xx responses. First failure (${failed.status}) for owner ${failed.ownerPhone} ` +
            `(${failed.contactCount} contacts): ${failed.snippet.slice(0, 250)}`,
        );
      } else {
        parts.push("No requests were made (check that owner + contact lists aren't empty).");
      }
    }
    zeroResultHint = parts.join(" ");
  }

  return {
    ok: errors === 0,
    window_start: since.toISOString(),
    window_end: until.toISOString(),
    owner_phones: ownerPhones.length,
    known_contacts: contactPhones.length,
    messages_listed: listed.messages.length,
    text_messages_upserted: textsUpserted,
    leads_upserted: leadsUpserted,
    errors,
    endpoint_used: listed.endpointUsed,
    message: firstError
      ? `${errors} row error${errors === 1 ? "" : "s"}. First (${firstError.phase}): ${firstError.message}`
      : zeroResultHint,
  };
}

function summarizeAttempts(
  attempts: Array<{ status: number; pages: number; ownerPhone: string; contactCount: number; snippet: string }>,
): {
  total: number;
  by_status: Record<string, number>;
  total_pages: number;
  first_failure: { status: number; ownerPhone: string; contactCount: number; snippet: string } | null;
} {
  const by_status: Record<string, number> = {};
  let total_pages = 0;
  let first_failure: {
    status: number;
    ownerPhone: string;
    contactCount: number;
    snippet: string;
  } | null = null;
  for (const a of attempts) {
    const k = String(a.status);
    by_status[k] = (by_status[k] ?? 0) + 1;
    total_pages += a.pages;
    if (!first_failure && a.status >= 400) {
      first_failure = {
        status: a.status,
        ownerPhone: a.ownerPhone,
        contactCount: a.contactCount,
        snippet: a.snippet,
      };
    }
  }
  return { total: attempts.length, by_status, total_pages, first_failure };
}

/**
 * Our GoTo lines. Union of lead_sources.goto_number + tracking_numbers
 * (where source_system is 'goto' or NULL = "any provider"). Returns
 * normalized 10-digit phones; the messaging client converts to E.164.
 */
async function loadOwnerPhones(supabase: SupabaseClient): Promise<string[]> {
  const out = new Set<string>();

  const { data: tn } = await supabase
    .from("tracking_numbers")
    .select("phone_normalized, source_system");
  for (const t of tn ?? []) {
    const sys = (t.source_system as string | null)?.toLowerCase() ?? null;
    if (sys && sys !== "goto") continue; // skip CallRail-specific numbers
    if (t.phone_normalized) out.add(t.phone_normalized as string);
  }

  const { data: ls } = await supabase
    .from("lead_sources")
    .select("goto_number")
    .not("goto_number", "is", null);
  for (const s of ls ?? []) {
    const n = normalizePhone(s.goto_number ?? null);
    if (n) out.add(n);
  }

  return [...out];
}

// Per-sync cap on contact phones queried. The API needs one HTTP request
// per (owner, contact) pair; with 8 owners that's 8N requests per sync.
// 200 → 1600 requests (~5 min worst case). Most recent activity wins;
// older contacts roll in over subsequent sync runs.
const MAX_CONTACTS_PER_SYNC = 200;

/**
 * Most-recently-active customer phones we've seen via another channel,
 * capped to MAX_CONTACTS_PER_SYNC. The /messaging/v1/messages endpoint
 * requires a specific contact phone per request, so we can only "sync"
 * messages with phones we already know about. New inbound texters surface
 * via the webhook, not here.
 *
 * Sources unioned (with timestamps):
 *   - leads.last_contact_at (best signal — already deduped per phone)
 *   - call_records.call_date for any phone not in leads
 *   - text_messages.message_date for any phone in neither of the above
 */
async function loadKnownContactPhones(supabase: SupabaseClient): Promise<string[]> {
  const byPhone = new Map<string, number>(); // phone -> latest activity epoch

  const note = (phone: string | null, when: string | null | undefined) => {
    if (!phone) return;
    const ts = when ? new Date(when).getTime() : 0;
    const cur = byPhone.get(phone) ?? 0;
    if (ts > cur) byPhone.set(phone, ts);
  };

  // leads is the consolidated source — one row per phone — so we start here.
  const { data: leads } = await supabase
    .from("leads")
    .select("phone_normalized, last_contact_at, lead_date")
    .not("phone_normalized", "is", null)
    .order("last_contact_at", { ascending: false })
    .limit(2000);
  for (const r of leads ?? []) {
    note(
      (r.phone_normalized as string) ?? null,
      (r.last_contact_at as string) ?? (r.lead_date as string) ?? null,
    );
  }

  // call_records, in case a phone slipped past the lead-creation path
  // (e.g. excluded phones) — they may still want sync coverage.
  const { data: calls } = await supabase
    .from("call_records")
    .select("caller_phone_normalized, call_date")
    .not("caller_phone_normalized", "is", null)
    .order("call_date", { ascending: false })
    .limit(2000);
  for (const r of calls ?? []) {
    note((r.caller_phone_normalized as string) ?? null, (r.call_date as string) ?? null);
  }

  // text_messages — for phones that only appeared via prior text.
  const { data: txt } = await supabase
    .from("text_messages")
    .select("contact_phone_normalized, message_date")
    .not("contact_phone_normalized", "is", null)
    .order("message_date", { ascending: false })
    .limit(2000);
  for (const r of txt ?? []) {
    note((r.contact_phone_normalized as string) ?? null, (r.message_date as string) ?? null);
  }

  return [...byPhone.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_CONTACTS_PER_SYNC)
    .map(([phone]) => phone);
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
