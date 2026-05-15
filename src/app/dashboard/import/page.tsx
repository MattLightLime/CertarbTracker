import { createSupabaseServer } from "@/lib/supabase/server";
import { JobberImportForm } from "@/components/JobberImportForm";
import { GotoSyncButton } from "@/components/GotoSyncButton";
import { GotoTextSyncButton } from "@/components/GotoTextSyncButton";
import { GotoWebhookSetup } from "@/components/GotoWebhookSetup";
import { CallRailSyncButton } from "@/components/CallRailSyncButton";
import { CallRailTextSyncButton } from "@/components/CallRailTextSyncButton";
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

  // Stale-sync detection: warn if no GoTo API sync in 12h (cron runs every 6h).
  const { data: lastGotoSync } = await supabase
    .from("data_sync_log")
    .select("started_at, sync_type")
    .in("sync_type", ["goto_reports_pull"])
    .in("status", ["completed", "partial"])
    .order("started_at", { ascending: false })
    .limit(1);
  const lastImportAt = lastGotoSync?.[0]?.started_at;
  const staleHours = lastImportAt
    ? (Date.now() - new Date(lastImportAt).getTime()) / 3_600_000
    : Infinity;
  const isStale = staleHours > 12;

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
            ? `last GoTo sync was ${Math.round(staleHours)}h ago.`
            : "no GoTo sync yet."}{" "}
          Click <strong>Sync GoTo calls now</strong> below or check the cron is running.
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
        <h2 className="mb-3 text-base font-medium">GoTo Connect call sync</h2>
        <p className="mb-3 text-xs text-muted-foreground">
          Pulls every call in the account — including queue-routed, AI-receptionist, and
          missed calls. Idempotent on conversationSpaceId, so re-running is safe. Cron fires at{" "}
          <strong>6am, noon, 6pm, and midnight Central</strong>. The button below forces a
          manual pull; the dropdown lets you backfill up to 30 days at once.
        </p>
        <GotoSyncButton />
      </section>

      <section className="rounded-lg border border-border p-6">
        <h2 className="mb-3 text-base font-medium">GoTo Connect real-time webhook</h2>
        <p className="mb-3 text-xs text-muted-foreground">
          Registers a notification channel with GoTo so call events POST to us in
          real time, instead of waiting for the next sync. <strong>Channels expire</strong> —
          if real-time events have stopped, hit re-register to mint a fresh one.
          The sync buttons above remain the safety net regardless.
        </p>
        <GotoWebhookSetup />
      </section>

      <section className="rounded-lg border border-border p-6">
        <h2 className="mb-3 text-base font-medium">GoTo Connect text sync</h2>
        <p className="mb-3 text-xs text-muted-foreground">
          Account-wide SMS/MMS pull via GoTo&apos;s message-reports API — the
          same data behind the portal&apos;s inbound-messages report. Captures
          every text across every line; idempotent on message id. Lands in{" "}
          <strong>Text Messages</strong>; inbound texts also create/update a
          lead. Backfill up to 30 days. (This is a metadata log — who/when/
          direction — not message bodies, same as the call log.)
        </p>
        <GotoTextSyncButton />
      </section>

      <section className="rounded-lg border border-border p-6">
        <h2 className="mb-3 text-base font-medium">CallRail call sync</h2>
        <p className="mb-3 text-xs text-muted-foreground">
          Pulls calls from every configured CallRail account. Each call is attributed via the
          tracking-number table. Cron fires at{" "}
          <strong>6:30am, 12:30pm, 6:30pm, and 12:30am Central</strong> (offset 30 min from
          GoTo to spread load). Real-time delivery on tracking lines with the webhook
          configured; this sync is the safety net for the rest. Backfill up to 90 days.
        </p>
        <CallRailSyncButton />
      </section>

      <section className="rounded-lg border border-border p-6">
        <h2 className="mb-3 text-base font-medium">CallRail text sync</h2>
        <p className="mb-3 text-xs text-muted-foreground">
          Account-wide SMS/MMS pull via CallRail&apos;s{" "}
          <code className="rounded bg-muted px-1 py-0.5">/text-messages.json</code>{" "}
          endpoint — pulls full text-message threads (with bodies) across every
          tracking number. Idempotent on message id. Inbound texts create/update
          a lead. Backfill up to 90 days.
        </p>
        <CallRailTextSyncButton />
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
