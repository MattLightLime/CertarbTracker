"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { formatDateTime } from "@/lib/utils/datetime";

interface Status {
  active: boolean;
  registered_at?: string;
  details?: {
    channelId?: string;
    webhookUrl?: string;
    successful_subscriptions?: number;
    user_count?: number;
  };
}

interface RegisterResult {
  ok?: boolean;
  step?: string;
  status?: number;
  body?: string;
  channelId?: string;
  channelUrl?: string;
  webhookUrl?: string;
  user_count?: number;
  successful_subscriptions?: number;
  subscriptions?: Array<{ userKey: string; status: number; ok: boolean; body: string }>;
  attempts?: Array<{ url: string; method: string; status: number; body: string; allow?: string }>;
  error?: string;
}

export function GotoWebhookSetup() {
  const router = useRouter();
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RegisterResult | null>(null);

  useEffect(() => {
    fetch("/api/setup/goto-webhook")
      .then((r) => r.json())
      .then(setStatus)
      .catch(() => setStatus({ active: false }));
  }, []);

  async function activate() {
    setBusy(true);
    setResult(null);
    const res = await fetch("/api/setup/goto-webhook", { method: "POST" });
    const data: RegisterResult = await res.json();
    setResult(data);
    setBusy(false);
    if (data.ok) {
      const fresh = await fetch("/api/setup/goto-webhook").then((r) => r.json());
      setStatus(fresh);
      router.refresh();
    }
  }

  async function deactivate() {
    if (!confirm("Disconnect the GoTo webhook? Real-time call ingestion will stop.")) return;
    setBusy(true);
    await fetch("/api/setup/goto-webhook", { method: "DELETE" });
    setStatus({ active: false });
    setResult(null);
    setBusy(false);
    router.refresh();
  }

  return (
    <div className="space-y-3">
      {status?.active ? (
        <div className="rounded-md border border-emerald-500/40 bg-emerald-500/10 p-3 text-sm">
          <div>✅ Webhook active</div>
          {status.details?.webhookUrl && (
            <div className="mt-1 text-xs text-muted-foreground break-all">
              URL: <code>{status.details.webhookUrl}</code>
            </div>
          )}
          {status.details?.successful_subscriptions !== undefined && (
            <div className="mt-1 text-xs text-muted-foreground">
              {status.details.successful_subscriptions > 0
                ? "Account-wide subscription active (covers all users)"
                : "Subscription not yet established"}
            </div>
          )}
          {status.registered_at && (
            <div className="text-xs text-muted-foreground">
              Registered: {formatDateTime(status.registered_at)}
            </div>
          )}
          <p className="mt-2 text-xs text-muted-foreground">
            GoTo notification channels expire — if events have stopped, re-register
            to mint a fresh channel. &quot;Active&quot; here only means a channel was
            registered at some point, not that it&apos;s still alive.
          </p>
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              onClick={activate}
              disabled={busy}
              className="rounded-md bg-accent px-3 py-1 text-xs font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
            >
              {busy ? "Re-registering…" : "Re-register (refresh channel)"}
            </button>
            <button
              type="button"
              onClick={deactivate}
              disabled={busy}
              className="rounded-md border border-border px-3 py-1 text-xs hover:bg-muted disabled:opacity-50"
            >
              {busy ? "Disconnecting…" : "Disconnect"}
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={activate}
          disabled={busy}
          className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
        >
          {busy ? "Activating…" : "Activate real-time GoTo webhook"}
        </button>
      )}

      {result && !result.ok && (
        <div className="rounded-md border border-red-500/40 bg-red-500/10 p-3 text-xs">
          <div className="font-medium">Failed at step: {result.step ?? "unknown"}</div>
          {result.status && <div>Status: {result.status}</div>}
          {result.webhookUrl && (
            <div className="mt-1 break-all">
              Webhook URL: <code>{result.webhookUrl}</code>
            </div>
          )}
          {result.body && (
            <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap text-[10px]">
              {result.body}
            </pre>
          )}
          {result.attempts && result.attempts.length > 0 && (
            <details className="mt-2" open>
              <summary className="cursor-pointer">
                Channel-creation attempts ({result.attempts.length}) — interesting statuses (not 404/405) first
              </summary>
              <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap text-[10px]">
                {JSON.stringify(
                  [...result.attempts].sort((a, b) => {
                    const interesting = (s: number) => (s === 404 || s === 405 ? 1 : 0);
                    return interesting(a.status) - interesting(b.status);
                  }),
                  null,
                  2,
                )}
              </pre>
            </details>
          )}
          {result.subscriptions && result.subscriptions.length > 0 && (
            <details className="mt-2">
              <summary className="cursor-pointer">Subscription attempts ({result.subscriptions.length})</summary>
              <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap text-[10px]">
                {JSON.stringify(result.subscriptions, null, 2)}
              </pre>
            </details>
          )}
        </div>
      )}

      {result?.ok && result.successful_subscriptions === 0 && (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
          Channel created but 0 user subscriptions succeeded. The webhook URL is registered with
          GoTo, but no events will fire until we find the right subscription endpoint. Paste the
          subscription attempts (in the response JSON) to me and I&apos;ll fix the path.
        </div>
      )}
    </div>
  );
}
