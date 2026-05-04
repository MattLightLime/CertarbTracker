import { createSupabaseServer } from "@/lib/supabase/server";
import { JobberImportForm } from "@/components/JobberImportForm";
import { GotoSyncButton } from "@/components/GotoSyncButton";
import { GotoCsvUploadForm } from "@/components/GotoCsvUploadForm";
import { GotoWebhookSetup } from "@/components/GotoWebhookSetup";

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

  return (
    <div className="space-y-8">
      <header>
        <h1 className="text-2xl font-semibold">Import / Sync</h1>
        <p className="text-sm text-muted-foreground">
          Upload Jobber CSV exports for quotes, jobs, and invoices.
        </p>
      </header>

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
        <h2 className="mb-3 text-base font-medium">GoTo Connect call sync (API — limited)</h2>
        <p className="mb-3 text-xs text-muted-foreground">
          Pulls calls via the per-user GoTo API. <strong>Only catches calls answered by an
          individual user</strong> — queue-routed calls, AI-receptionist calls, and missed-by-everyone
          calls are not visible in the per-user history. Use the CSV import below for full coverage.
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
                    {new Date(l.started_at).toLocaleString()}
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
