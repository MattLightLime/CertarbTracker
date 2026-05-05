/**
 * GoTo Call Events Report API client.
 *
 * Per docs (developer.goto.com/guides/GoToConnect/16_CallEventsReport):
 *
 *   GET /call-events-report/v1/report-summaries?accountKey=&startTime=&endTime=
 *   → Lists every conversation in the time window (paginated).
 *     Includes calls regardless of how they were answered — queue, AI
 *     receptionist, multi-user, missed. THIS is the account-wide endpoint
 *     the per-user /call-history/v1/calls path doesn't expose.
 *
 *   GET /call-events-report/v1/reports/{conversationSpaceId}
 *   → Full call detail with all participants and state transitions.
 *
 * OAuth scope: cr.v1.read (already in our user's token).
 */
import type { GotoTokens } from "./auth";

const API = "https://api.goto.com/call-events-report/v1";

export interface CallReportSummary {
  conversationSpaceId: string;
  accountKey?: string;
  callCreated?: string;
  callEnded?: string;
}

export interface CallReportParticipant {
  participantId?: string;
  phoneNumber?: string;
  displayName?: string;
  name?: string;
  status?: { value?: string };
  type?: { value?: string; extensionNumber?: string };
}

export interface CallReport {
  conversationSpaceId: string;
  callCreated?: string;
  callEnded?: string;
  direction?: string;
  accountKey?: string;
  participants?: CallReportParticipant[];
  callStates?: Array<{ type?: string; timestamp?: string }>;
}

/**
 * Lists every call summary in [since, until] for the account. Auto-paginates.
 */
export async function listCallReportSummaries(
  tokens: GotoTokens,
  accountKey: string,
  since: Date,
  until: Date,
): Promise<CallReportSummary[]> {
  const all: CallReportSummary[] = [];
  let pageMarker: string | null = null;
  const MAX_PAGES = 200;

  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(`${API}/report-summaries`);
    url.searchParams.set("accountKey", accountKey);
    url.searchParams.set("startTime", since.toISOString());
    url.searchParams.set("endTime", until.toISOString());
    url.searchParams.set("pageSize", "100");
    if (pageMarker) url.searchParams.set("pageMarker", pageMarker);

    const res = await fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        Accept: "application/json",
      },
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`report-summaries failed (${res.status}): ${text.slice(0, 300)}`);
    }
    const data = (await res.json()) as {
      items?: CallReportSummary[];
      nextPageMarker?: string;
    };
    const items = data.items ?? [];
    all.push(...items);
    pageMarker = data.nextPageMarker ?? null;
    if (!pageMarker) break;
  }
  return all;
}

/**
 * Fetches the full call report for a single conversationSpaceId.
 */
export async function fetchCallReport(
  tokens: GotoTokens,
  conversationSpaceId: string,
): Promise<CallReport | null> {
  const url = `${API}/reports/${encodeURIComponent(conversationSpaceId)}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${tokens.access_token}`,
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    if (res.status === 404) return null;
    const text = await res.text();
    throw new Error(`reports/${conversationSpaceId} failed (${res.status}): ${text.slice(0, 200)}`);
  }
  return (await res.json()) as CallReport;
}

/**
 * Extracts the external customer's phone number from a report's participants.
 * Returns the first participant whose type indicates an external (PSTN/MOBILE/
 * EXTERNAL) leg, falling back to any participant with a 10-digit phone number.
 */
export function findExternalParticipant(
  report: CallReport,
): CallReportParticipant | null {
  const ps = report.participants ?? [];
  // Strong signal: type.value is EXTERNAL/PSTN/MOBILE
  const explicit = ps.find((p) => {
    const t = p.type?.value?.toUpperCase() ?? "";
    return t === "EXTERNAL" || t === "PSTN" || t === "MOBILE";
  });
  if (explicit) return explicit;
  // Fallback: any participant with a phoneNumber that doesn't look like an extension
  return (
    ps.find((p) => p.phoneNumber && /^\+?\d{10,15}$/.test(p.phoneNumber)) ?? null
  );
}

/**
 * Extracts the answering staff member from a report.
 */
export function findAnsweringParticipant(
  report: CallReport,
): CallReportParticipant | null {
  const ps = report.participants ?? [];
  return (
    ps.find(
      (p) =>
        (p.status?.value ?? "").toUpperCase() === "ANSWERED" &&
        (p.type?.value ?? "").toUpperCase() !== "EXTERNAL",
    ) ?? null
  );
}

/**
 * Determines the call_result based on participant statuses + callStates.
 */
export function deriveCallResult(report: CallReport): string {
  const states = report.callStates ?? [];
  const lastType = states[states.length - 1]?.type?.toUpperCase();
  if (lastType === "ANSWERED") return "answered";

  const anyAnswered = (report.participants ?? []).some(
    (p) => (p.status?.value ?? "").toUpperCase() === "ANSWERED",
  );
  if (anyAnswered) return "answered";

  const anyVoicemail = (report.participants ?? []).some(
    (p) => (p.status?.value ?? "").toUpperCase().includes("VOICEMAIL"),
  );
  if (anyVoicemail) return "voicemail";

  return "missed";
}
