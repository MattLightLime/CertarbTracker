import { NextResponse } from "next/server";
import Papa from "papaparse";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { parseGotoCsv } from "@/lib/csv/goto-calls";
import { finishSync, startSync } from "@/lib/sync/log";
import { normalizePhone } from "@/lib/utils/phone";
import { importTokenMatches } from "@/lib/auth/import-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /api/import/goto-csv-fetch
 *
 * Server-side CSV fetcher for automation. Body:
 *   { "url": "https://...some.csv?signed_url=...", "kind": "goto" }
 *
 * Auth: IMPORT_TOKEN required (header or query). Designed for Zapier /
 * Make / cron-job.org / iCloud Drive shared-link triggers.
 *
 * Pulls the CSV at the given URL, runs it through the GoTo Call Reports
 * parser, and upserts call_records + leads. Same idempotency as the
 * UI-triggered import.
 */
export async function POST(req: Request) {
  if (!importTokenMatches(req)) {
    return NextResponse.json(
      { error: "unauthorized — provide X-Import-Token header or ?token= query" },
      { status: 401 },
    );
  }

  let logId: string | null = null;
  const supabase = createSupabaseAdmin();

  let body: { url?: string } = {};
  try {
    body = (await req.json()) as { url?: string };
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const sourceUrl = body.url;
  if (!sourceUrl || !/^https?:\/\//i.test(sourceUrl)) {
    return NextResponse.json(
      { error: "missing or invalid 'url' (must be http/https)" },
      { status: 400 },
    );
  }

  try {
    const fetchRes = await fetch(sourceUrl);
    if (!fetchRes.ok) {
      return NextResponse.json(
        { error: `fetch failed: ${fetchRes.status} ${fetchRes.statusText}` },
        { status: 502 },
      );
    }
    const csvText = await fetchRes.text();

    const parsed = Papa.parse<Record<string, unknown>>(csvText, {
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
      sync_type: "goto_csv_fetch",
      source_table: "call_records",
      batch_id: batchId,
      file_name: sourceUrl.slice(-120),
    });

    const { parsed: rows, skipped } = parseGotoCsv(parsed.data);

    const { data: sources } = await supabase
      .from("lead_sources")
      .select("id, slug, goto_number");
    const slugToId = new Map((sources ?? []).map((s) => [s.slug, s.id as string]));
    const trackingNumToSlug = new Map<string, string>();
    for (const s of sources ?? []) {
      const n = normalizePhone(s.goto_number ?? null);
      if (n) trackingNumToSlug.set(n, s.slug);
    }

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
      let sourceSlug: string | null = null;
      if (r.tracking_number_norm && trackingNumToSlug.has(r.tracking_number_norm)) {
        sourceSlug = trackingNumToSlug.get(r.tracking_number_norm) ?? null;
      } else {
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
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finishSync(supabase, logId, "failed", {}, { message });
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
