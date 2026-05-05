import { createSupabaseServer } from "@/lib/supabase/server";
import { JobberImportForm } from "@/components/JobberImportForm";
import { GotoSyncButton } from "@/components/GotoSyncButton";
import { GotoCsvUploadForm } from "@/components/GotoCsvUploadForm";
import { GotoWebhookSetup } from "@/components/GotoWebhookSetup";
import { formatDateTime } from "@/lib/utils/datetime";

export const dynamic = "force-dynamic";

export default async function ImportPage() {
  const supabase = createSupabaseServer();
  const { data: log } = await supabase
    .from("data_sync_log")
    .select(
      "id, sync_type, source_table, status, records_processed, records_created, records_updated, records_skipped, records_errored, file_name, started_at, completed_at",
    )
    .order("started_at", { ascending: false })
    .limit(20);

  // Stale-import detection: warn if no GoTo CSV import in 36h
  const { data: lastGotoCsv } = await supabase
    .from("data_sync_log")
    .select("started_at, sync_type")
    .in("sync_type", ["goto_csv_import", "goto_csv_fetch", "csv_import"])
    .in("status", ["completed", "partial"])
    .order("started_at", { ascending: false })
    .limit(1);
  const lastImportAt = lastGotoCsv?.[0]?.started_at;
  const staleHours = lastImportAt
    ? (Date.now() - new Date(lastImportAt).getTime()) / 3_600_000
    : Infinity;
  const isStale = staleHours > 36;

  return (
    <div className="space-y-8">
      <header>
        <h1 className="text-2xl font-semibold">Import / Sync</h1>
        <p className="text-sm text-muted-foreground">
          Upload Jobber CSV exports for quotes, jobs, and invoices.
        </p>
      </header>

      {isStale && (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
          <strong>Stale data:</strong>{" "}
          {lastImportAt
            ? `last GoTo CSV import was ${Math.round(staleHours)}h ago.`
            : "no GoTo CSV imports yet."}{" "}
          Upload a fresh export below or check your auto-import setup.
        </div>
      )}

      <section className="rounded-lg border border-border p-6">
        <h2 className="mb-3 text-base font-medium">Jobber CSV upload</h2>
        <JobberImportForm />
        <p className="mt-3 text-xs text-muted-foreground">
          The kind (quotes / jobs / invoices) is auto-detected from the header row, or you can pick it
          explicitly. Re-uploading the same export is safe — rows upsert on the natural key.
        </p>
      </section>

      <section className="rounded-lg border border-border p-6">
        <h2 className="mb-3 text-base font-medium">GoTo real-time webhook (recommended)</h2>
        <p className="mb-3 text-xs text-muted-foreground">
          Registers our app as a webhook receiver with GoTo. Every call event fires to{" "}
          <code>/api/webhooks/goto</code> in real time — including queue calls, AI receptionist
          handoffs, and missed calls. No polling, no CSV uploads. The setup creates a notification
          channel and subscribes each user&apos;s call events to it.
        </p>
        <GotoWebhookSetup />
      </section>

      <section className="rounded-lg border border-border p-6">
        <h2 className="mb-3 text-base font-medium">GoTo Connect call sync (account-wide)</h2>
        <p className="mb-3 text-xs text-muted-foreground">
          Pulls every call in the account via GoTo&apos;s Call Events Report API — including
          queue-routed calls, AI-receptionist calls, and missed-by-everyone calls. Lists call
          summaries for the time window, fetches full participant detail for each new
          conversation, and upserts. Idempotent on conversationSpaceId. Runs every 6 hours via
          cron; this button forces a manual pull.
        </p>
        <GotoSyncButton />
      </section>

      <section className="rounded-lg border border-border p-6">
        <h2 className="mb-3 text-base font-medium">GoTo Call Reports CSV</h2>
        <p className="mb-3 text-xs text-muted-foreground">
          Export from GoTo Admin → <strong>Call Reports → All calls</strong> → Export → CSV.
          Captures every call (including queue + AI receptionist + missed). Idempotent — safe to
          re-upload overlapping date ranges. Inbound rows with a 10-digit caller phone become leads;
          attribution lands when a participant phone matches a configured tracking number on{" "}
          <code>lead_sources.goto_number</code>.
        </p>
        <GotoCsvUploadForm />

        <details className="mt-4 rounded-md bg-muted/30 p-3 text-xs">
          <summary className="cursor-pointer font-medium">Auto-import setup</summary>
          <div className="mt-2 space-y-2 text-muted-foreground">
            <p>
              External services can POST CSVs directly. Set <code>IMPORT_TOKEN</code> in Vercel
              env vars to any random string, then use either path:
            </p>
            <p className="font-mono text-[11px]">
              <strong>Multipart upload</strong>
              <br />
              POST /api/import/goto-csv
              <br />
              Header: X-Import-Token: &lt;token&gt;
              <br />
              Body: multipart/form-data with field <code>file</code>
            </p>
            <p className="font-mono text-[11px]">
              <strong>URL fetch (Zapier/Make-friendly)</strong>
              <br />
              POST /api/import/goto-csv-fetch
              <br />
              Header: X-Import-Token: &lt;token&gt;
              <br />
              Body: <code>{`{"url": "https://..."}`}</code>
            </p>
            <p>
              Three common automation paths: (1) <strong>Postmark Inbound</strong> — give GoTo
              an inbound address, Postmark POSTs the email&apos;s CSV attachment to /goto-csv;
              (2) <strong>Zapier/Make</strong> — Gmail filter on GoTo emails → POST attachment to
              /goto-csv; (3) <strong>cron-job.org</strong> with a Drive direct-download URL → POST
              to /goto-csv-fetch.
            </p>
          </div>
        </details>
      </section>

      <section>
        <h2 className="mb-3 text-base font-medium">Recent sync activity</h2>
        <div className="overflow-x-auto rounded-lg border border-border">
          <table className="min-w-full text-sm">
            <thead className="bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-3 py-2">Started</th>
                <th className="px-3 py-2">Type</th>
                <th className="px-3 py-2">Target</th>
                <th className="px-3 py-2">File</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2 text-right">Processed</th>
                <th className="px-3 py-2 text-right">Upserted</th>
                <th className="px-3 py-2 text-right">Skipped</th>
                <th className="px-3 py-2 text-right">Errored</th>
              </tr>
            </thead>
            <tbody>
              {(log ?? []).map((l) => (
                <tr key={l.id} className="border-t border-border">
                  <td className="px-3 py-2 text-xs text-muted-foreground">
                    {formatDateTime(l.started_at)}
                  </td>
                  <td className="px-3 py-2">{l.sync_type}</td>
                  <td className="px-3 py-2">{l.source_table}</td>
                  <td className="px-3 py-2 text-xs">{l.file_name ?? "—"}</td>
                  <td className="px-3 py-2">
                    <span className={statusClass(l.status)}>{l.status}</span>
                  </td>
                  <td className="px-3 py-2 text-right">{l.records_processed ?? 0}</td>
                  <td className="px-3 py-2 text-right">
                    {(l.records_created ?? 0) + (l.records_updated ?? 0)}
                  </td>
                  <td className="px-3 py-2 text-right">{l.records_skipped ?? 0}</td>
                  <td className="px-3 py-2 text-right">{l.records_errored ?? 0}</td>
                </tr>
              ))}
              {(!log || log.length === 0) && (
                <tr>
                  <td colSpan={9} className="px-3 py-8 text-center text-muted-foreground">
                    No sync activity yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function statusClass(status: string) {
  switch (status) {
    case "completed":
      return "rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs text-emerald-600";
    case "partial":
      return "rounded-full bg-amber-500/15 px-2 py-0.5 text-xs text-amber-600";
    case "failed":
      return "rounded-full bg-red-500/15 px-2 py-0.5 text-xs text-red-600";
    case "started":
      return "rounded-full bg-blue-500/15 px-2 py-0.5 text-xs text-blue-600";
    default:
      return "text-xs";
  }
}
