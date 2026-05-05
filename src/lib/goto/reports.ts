/**
 * GoTo Call Events Report API client.
 *
 * Per docs + verified against actual responses:
 *
 *   GET /call-events-report/v1/report-summaries?accountKey=&startTime=&endTime=
 *   → Lists every conversation in the window with EVERYTHING we need:
 *      caller.number   = customer's phone number (E.164)
 *      caller.name     = CNAM display name (e.g. "MURFREESBORO TN")
 *      caller.type.number = tracking line they dialed
 *      caller.type.name   = tracking line's display name
 *      callerOutcome   = "LEFT_DIAL_PLAN" | "ANSWERED" | etc
 *      callAnswered    = ISO timestamp if answered
 *
 *   GET /call-events-report/v1/reports/{conversationSpaceId}
 *   → Per-call detail. Same caller info wrapped differently — only needed
 *     if we want callStates / IVR routing detail.
 *
 * Scope: cr.v1.read (already in our token).
 */
import type { GotoTokens } from "./auth";

const API = "https://api.goto.com/call-events-report/v1";

/** Caller node: has the customer at top-level + tracking line nested in `type`. */
export interface CallerNode {
  name?: string;
  number?: string;
  legId?: string;
  recordingId?: string;
  type?: {
    value?: string;
    phoneNumberId?: string;
    number?: string;
    name?: string;
    callProvider?: string;
  };
}

export interface CallReportSummary {
  conversationSpaceId: string;
  accountKey?: string;
  callCreated?: string;
  callAnswered?: string;
  callEnded?: string;
  callInitiator?: string;
  direction?: string;
  caller?: CallerNode;
  callerOutcome?: string;
  participants?: CallerNode[];
}

export interface ReportParticipant {
  id?: string;
  legId?: string;
  type?: {
    value?: string;
    number?: string;
    name?: string;
    phoneNumberId?: string;
    extensionNumber?: string;
    caller?: { name?: string; number?: string };
    callee?: { name?: string; number?: string };
    callProvider?: string;
  };
  status?: { value?: string };
  recordings?: Array<{ id?: string; startTimestamp?: string }>;
}

export interface CallReport {
  conversationSpaceId: string;
  callCreated?: string;
  callEnded?: string;
  direction?: string;
  accountKey?: string;
  callInitiator?: string;
  participants?: ReportParticipant[];
  callStates?: Array<{ type?: string; timestamp?: string; participants?: ReportParticipant[] }>;
}

/** Lists every call summary in [since, until]. Auto-paginates. */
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

/** Fetches the full call report for a single conversationSpaceId. */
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
 * Parse a summary into the fields we need. Returns null if the summary
 * doesn't have an external customer phone (shouldn't happen for inbound
 * calls but defensive).
 */
export interface ParsedSummary {
  conversationSpaceId: string;
  isInbound: boolean;
  callDate: string;
  callAnswered: string | null;
  callEnded: string | null;
  durationSec: number | null;
  customerPhone: string | null;
  customerName: string | null;
  trackingNumber: string | null;
  trackingName: string | null;
  callerOutcome: string | null;
  callResult: "answered" | "missed" | "voicemail";
}

export function parseCallSummary(s: CallReportSummary): ParsedSummary {
  const direction = (s.direction ?? "").toUpperCase();
  const isInbound = direction === "INBOUND";

  // Customer is at summary.caller.{number, name}
  const customerPhone = s.caller?.number ?? null;
  const customerName = s.caller?.name ?? null;

  // Tracking line dialed is at summary.caller.type.{number, name}
  const trackingNumber = s.caller?.type?.number ?? null;
  const trackingName = s.caller?.type?.name ?? null;

  const callDate = s.callCreated ?? new Date().toISOString();
  const callAnswered = s.callAnswered ?? null;
  const callEnded = s.callEnded ?? null;

  const durationSec =
    callEnded && s.callCreated
      ? Math.round((new Date(callEnded).getTime() - new Date(s.callCreated).getTime()) / 1000)
      : null;

  // callerOutcome alone is unreliable — GoTo labels the FINAL event
  // (e.g. "LEFT_DIAL_PLAN" when the customer eventually hangs up) even when
  // a human answered earlier in the call. Use participants + duration as
  // the actual "did someone pick up" signal.
  //
  // Logic:
  //   - VOICEMAIL outcome  → voicemail (definitive)
  //   - NORMAL outcome     → answered (definitive)
  //   - has participant + duration >= 15s → answered (connected to someone)
  //   - otherwise          → missed
  //
  // The 15-second threshold filters out IVR-only interactions: an IVR
  // greeting + caller hangup typically takes <10s. A real conversation,
  // even a brief one, usually crosses 15s.
  const outcome = s.callerOutcome?.toUpperCase() ?? "";
  const hasConnectedParticipant = (s.participants ?? []).some(
    (p) => !!p.number || !!p.recordingId,
  );
  const longEnough = (durationSec ?? 0) >= 15;

  let callResult: "answered" | "missed" | "voicemail" = "missed";
  if (outcome.includes("VOICEMAIL")) {
    callResult = "voicemail";
  } else if (
    outcome === "NORMAL" ||
    outcome === "ANSWERED" ||
    outcome.includes("ANSWERED_BY") ||
    (hasConnectedParticipant && longEnough)
  ) {
    callResult = "answered";
  } else {
    callResult = "missed";
  }

  return {
    conversationSpaceId: s.conversationSpaceId,
    isInbound,
    callDate,
    callAnswered,
    callEnded,
    durationSec,
    customerPhone,
    customerName,
    trackingNumber,
    trackingName,
    callerOutcome: s.callerOutcome ?? null,
    callResult,
  };
}
