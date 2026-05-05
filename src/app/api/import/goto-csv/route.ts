import { NextResponse } from "next/server";
import Papa from "papaparse";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { createSupabaseServer } from "@/lib/supabase/server";
import { parseGotoCsv } from "@/lib/csv/goto-calls";
import { finishSync, startSync } from "@/lib/sync/log";
import { normalizePhone } from "@/lib/utils/phone";
import { importTokenMatches } from "@/lib/auth/import-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /api/import/goto-csv
 *
 * Accepts GoTo's "Call Reports → All calls" CSV export. Idempotent on
 * Conversation space id. Inbound rows with a 10-digit caller phone become
 * leads.
 *
 * Auth: either a logged-in Supabase session (for the dashboard upload UI) OR
 * a valid IMPORT_TOKEN (for external triggers like Zapier / Postmark / cron).
 */
export async function POST(req: Request) {
  // Token auth path — short-circuits the session check
  if (!importTokenMatches(req)) {
    const auth = createSupabaseServer();
    const {
      data: { user },
    } = await auth.auth.getUser();
    if (!user) {
      return NextResponse.json(
        { error: "unauthorized — provide X-Import-Token header or sign in" },
        { status: 401 },
      );
    }
  }
  return processGotoCsvUpload(req);
}

async function processGotoCsvUpload(req: Request) {
  let logId: string | null = null;
  const supabase = createSupabaseAdmin();

  try {
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json({ error: "missing 'file' field" }, { status: 400 });
    }

    const text = await file.text();
    const parsed = Papa.parse<Record<string, unknown>>(text, {
      header: true,
      skipEmptyLines: "greedy",
      transformHeader: (h) => h.trim(),
    });
    if (parsed.errors.length > 0 && parsed.data.length === 0) {
      return NextResponse.json(
        { error: "csv parse failed", details: parsed.errors.slice(0, 3) },
        { status: 400 },
      );
    }

    const batchId = crypto.randomUUID();
    logId = await startSync(supabase, {
      sync_type: "goto_csv_import",
      source_table: "call_records",
      batch_id: batchId,
      file_name: file.name,
    });

    const { parsed: rows, skipped } = parseGotoCsv(parsed.data);

    // Lead-source lookup for tracking-number attribution.
    const { data: sources } = await supabase
      .from("lead_sources")
      .select("id, slug, goto_number");
    const slugToId = new Map((sources ?? []).map((s) => [s.slug, s.id as string]));
    const trackingNumToSlug = new Map<string, string>();
    for (const s of sources ?? []) {
      const n = normalizePhone(s.goto_number ?? null);
      if (n) trackingNumToSlug.set(n, s.slug);
    }

    // First-time-caller: pre-load known phones.
    const phonesInBatch = new Set<string>();
    for (const r of rows) {
      if (r.direction === "inbound" && r.caller_phone_normalized) {
        phonesInBatch.add(r.caller_phone_normalized);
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

    rows.sort(
      (a, b) => new Date(a.call_date).getTime() - new Date(b.call_date).getTime(),
    );

    let callsUpserted = 0;
    let leadsUpserted = 0;
    let errors = 0;

    for (const r of rows) {
      // Source from tracking number if it's one we configured.
      let sourceSlug: string | null = null;
      if (r.tracking_number_norm && trackingNumToSlug.has(r.tracking_number_norm)) {
        sourceSlug = trackingNumToSlug.get(r.tracking_number_norm) ?? null;
      } else {
        // Try any other participant phone
        for (const p of r.participant_phones) {
          if (trackingNumToSlug.has(p)) {
            sourceSlug = trackingNumToSlug.get(p) ?? null;
            break;
          }
        }
      }
      const sourceId = sourceSlug ? slugToId.get(sourceSlug) ?? null : null;

      const isFirstTime =
        r.direction === "inbound" && r.caller_phone_normalized
          ? (() => {
              const known =
                knownPhones.has(r.caller_phone_normalized) ||
                seenInBatch.has(r.caller_phone_normalized);
              seenInBatch.add(r.caller_phone_normalized);
              return !known;
            })()
          : null;

      const { error: crErr } = await supabase.from("call_records").upsert(
        {
          source_system: "goto",
          external_id: r.external_id,
          caller_phone_raw: r.caller_phone_raw,
          caller_phone_normalized: r.caller_phone_normalized,
          called_number: r.tracking_number_norm,
          called_number_label: r.tracking_label,
          call_date: r.call_date,
          duration_sec: r.duration_sec,
          direction: r.direction,
          call_result: r.was_answered ? "answered" : (r.call_result?.toLowerCase().includes("voicemail") ? "voicemail" : "missed"),
          tracking_number: r.tracking_number_norm,
          lead_source_id: sourceId,
          participants: r.participants_raw,
          caller_name: r.caller_name,
          answered_by_name: r.was_answered ? r.tracking_label : null,
          is_first_time_caller: isFirstTime,
        },
        { onConflict: "source_system,external_id" },
      );
      if (crErr) {
        errors += 1;
        continue;
      }
      callsUpserted += 1;

      if (r.direction === "inbound" && r.caller_phone_normalized) {
        const [first, ...rest] = (r.caller_name ?? "").trim().split(/\s+/);
        const last = rest.join(" ") || null;
        const { error: leadErr } = await supabase.from("leads").upsert(
          {
            first_name: first || null,
            last_name: last,
            phone_normalized: r.caller_phone_normalized,
            phone_raw: r.caller_phone_raw,
            lead_source_id: sourceId,
            source_raw: r.tracking_label ?? r.tracking_number_norm ?? null,
            status: "new",
            lead_date: r.call_date,
            ingestion_source: "goto_csv",
            external_id: r.external_id,
            raw_data: { ...r } as unknown as Record<string, unknown>,
            call_duration_sec: r.duration_sec,
          },
          { onConflict: "ingestion_source,external_id" },
        );
        if (leadErr) errors += 1;
        else leadsUpserted += 1;
      }
    }

    const status = errors > 0 ? "partial" : "completed";
    await finishSync(
      supabase,
      logId,
      status,
      {
        records_processed: parsed.data.length,
        records_created: leadsUpserted,
        records_updated: callsUpserted,
        records_skipped: skipped.length,
        records_errored: errors,
      },
      skipped.slice(0, 50),
    );

    return NextResponse.json({
      ok: true,
      batch_id: batchId,
      processed: parsed.data.length,
      call_records_upserted: callsUpserted,
      leads_upserted: leadsUpserted,
      skipped: skipped.length,
      errored: errors,
      sample_skipped: skipped.slice(0, 5),
      headers_detected: parsed.meta.fields ?? [],
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finishSync(supabase, logId, "failed", {}, { message });
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
