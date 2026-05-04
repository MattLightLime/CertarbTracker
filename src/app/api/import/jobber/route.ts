import { NextResponse } from "next/server";
import Papa from "papaparse";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { detectJobberCsv } from "@/lib/csv/detect";
import { parseJobberQuotes } from "@/lib/csv/jobber-quotes";
import { parseJobberJobs } from "@/lib/csv/jobber-jobs";
import { parseJobberInvoices } from "@/lib/csv/jobber-invoices";
import { finishSync, startSync } from "@/lib/sync/log";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/import/jobber
 *
 * Accepts a multipart form with `file` (the CSV) and optional `kind`
 * ("quotes" | "jobs" | "invoices"). If `kind` is omitted, the type is
 * detected from the header row.
 *
 * Idempotent: each row upserts on its natural key (quote_number /
 * job_number / invoice_number). Re-uploading the same file is safe.
 */
export async function POST(req: Request) {
  let logId: string | null = null;
  const supabase = createSupabaseAdmin();

  try {
    const form = await req.formData();
    const file = form.get("file");
    const explicitKind = form.get("kind");

    if (!(file instanceof File)) {
      return NextResponse.json({ error: "missing 'file' field" }, { status: 400 });
    }

    const csvText = await file.text();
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

    const headers = parsed.meta.fields ?? [];
    const kind =
      (typeof explicitKind === "string" && ["quotes", "jobs", "invoices"].includes(explicitKind)
        ? (explicitKind as "quotes" | "jobs" | "invoices")
        : detectJobberCsv(headers));

    if (!kind) {
      return NextResponse.json(
        {
          error: "could not detect Jobber CSV kind",
          hint: "expected headers like 'Quote #', 'Job #', or 'Invoice #'",
          headers,
        },
        { status: 400 },
      );
    }

    const batchId = crypto.randomUUID();
    logId = await startSync(supabase, {
      sync_type: "csv_import",
      source_table: `jobber_${kind}`,
      batch_id: batchId,
      file_name: file.name,
    });

    const importedAt = new Date().toISOString();
    let created = 0;
    let updated = 0;
    let skipped = 0;
    let errored = 0;
    const errors: { row: number; reason: string }[] = [];

    if (kind === "quotes") {
      const { parsed: rows, skipped: bad } = parseJobberQuotes(parsed.data);
      skipped = bad.length;
      errors.push(...bad);

      const payload = rows.map((r) => ({
        ...r,
        csv_import_batch: batchId,
        imported_at: importedAt,
        updated_at: importedAt,
      }));

      // Chunk to 500 rows/upsert to stay well under PostgREST limits.
      for (let i = 0; i < payload.length; i += 500) {
        const chunk = payload.slice(i, i + 500);
        const { error, data } = await supabase
          .from("jobber_quotes")
          .upsert(chunk, { onConflict: "quote_number", ignoreDuplicates: false })
          .select("id");
        if (error) {
          errored += chunk.length;
          errors.push({ row: i, reason: error.message });
        } else {
          // PostgREST upsert doesn't distinguish insert vs update — count all as upserted.
          updated += data?.length ?? 0;
        }
      }
      created = payload.length - errored;
    } else if (kind === "jobs") {
      const { parsed: rows, skipped: bad } = parseJobberJobs(parsed.data);
      skipped = bad.length;
      errors.push(...bad);

      const payload = rows.map((r) => ({
        ...r,
        csv_import_batch: batchId,
        imported_at: importedAt,
        updated_at: importedAt,
      }));
      for (let i = 0; i < payload.length; i += 500) {
        const chunk = payload.slice(i, i + 500);
        const { error, data } = await supabase
          .from("jobber_jobs")
          .upsert(chunk, { onConflict: "job_number", ignoreDuplicates: false })
          .select("id");
        if (error) {
          errored += chunk.length;
          errors.push({ row: i, reason: error.message });
        } else {
          updated += data?.length ?? 0;
        }
      }
      created = payload.length - errored;
    } else {
      const { parsed: rows, skipped: bad } = parseJobberInvoices(parsed.data);
      skipped = bad.length;
      errors.push(...bad);

      const payload = rows.map((r) => ({
        ...r,
        csv_import_batch: batchId,
        imported_at: importedAt,
        updated_at: importedAt,
      }));
      for (let i = 0; i < payload.length; i += 500) {
        const chunk = payload.slice(i, i + 500);
        const { error, data } = await supabase
          .from("jobber_invoices")
          .upsert(chunk, { onConflict: "invoice_number", ignoreDuplicates: false })
          .select("id");
        if (error) {
          errored += chunk.length;
          errors.push({ row: i, reason: error.message });
        } else {
          updated += data?.length ?? 0;
        }
      }
      created = payload.length - errored;
    }

    const status = errored > 0 ? "partial" : "completed";
    await finishSync(supabase, logId, status, {
      records_processed: parsed.data.length,
      records_created: created,
      records_updated: updated,
      records_skipped: skipped,
      records_errored: errored,
    }, errors.slice(0, 50));

    return NextResponse.json({
      ok: true,
      kind,
      batch_id: batchId,
      processed: parsed.data.length,
      upserted: created,
      skipped,
      errored,
      sample_errors: errors.slice(0, 10),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finishSync(supabase, logId, "failed", {}, { message });
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
