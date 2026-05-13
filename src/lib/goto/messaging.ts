/**
 * GoTo Connect messaging (SMS/MMS) history client.
 *
 * Unverified endpoint. GoTo's API surface for messaging is not as well
 * documented as call-events. We try the most plausible URLs (mirroring the
 * call-events pattern) and surface every attempt + status in the error so the
 * sync log shows exactly which URL responded with what.
 *
 * Likely scope required: `messaging.v1.read` (or whatever GoTo calls it).
 * If our current OAuth token doesn't have that scope, every attempt will 403
 * and the error message will tell us which scope to add.
 *
 * To verify the real endpoint:
 *   1. https://developer.goto.com/Console — open the GoTo Connect docs
 *   2. Look for "Messaging" / "SMS" history APIs
 *   3. Paste the correct URL into ENDPOINTS below
 */
import type { GotoTokens } from "./auth";

const API = "https://api.goto.com";

// Tried in order. First HTTP 200 wins; failures are collected and surfaced.
// User-confirmed primary endpoint (per developer.goto.com/GoToConnect docs):
//   GET /messaging/v1/messages
// The rest are fallbacks in case the param names differ or we get redirected.
const ENDPOINTS = [
  `${API}/messaging/v1/messages`,
  `${API}/messaging-events/v1/report-summaries`,
  `${API}/messaging-events/v1/messages`,
  `${API}/messaging-history/v1/messages`,
];

export interface RawGotoMessage {
  id?: string;
  messageId?: string;
  conversationId?: string;
  direction?: string; // INBOUND | OUTBOUND
  body?: string;
  text?: string;
  // Different shapes GoTo could plausibly return:
  from?: { name?: string; number?: string } | string;
  to?: Array<{ name?: string; number?: string } | string> | { name?: string; number?: string } | string;
  fromNumber?: string;
  toNumber?: string;
  timestamp?: string;
  createdAt?: string;
  sentAt?: string;
  media?: Array<{ url?: string } | string>;
  // Bag for anything else
  [k: string]: unknown;
}

export interface ListMessagesAttempt {
  url: string;
  status: number;
  snippet: string;
}

export interface ListMessagesResult {
  messages: RawGotoMessage[];
  endpointUsed: string;
  attempts: ListMessagesAttempt[];
}

/**
 * Lists every messaging event in [since, until]. Tries each candidate
 * endpoint until one responds 200. Each candidate gets the same query
 * params as the call-events endpoint (accountKey, startTime/endTime,
 * pageSize/pageMarker) — wrong endpoints will surface as 400/404 in
 * the attempts array.
 */
export async function listGotoMessageSummaries(
  tokens: GotoTokens,
  accountKey: string,
  since: Date,
  until: Date,
): Promise<ListMessagesResult> {
  const attempts: ListMessagesAttempt[] = [];

  for (const baseUrl of ENDPOINTS) {
    const messages: RawGotoMessage[] = [];
    let pageMarker: string | null = null;
    let endpointWorked = false;

    const MAX_PAGES = 200;
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = new URL(baseUrl);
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

      if (page === 0) {
        // Log the first-page attempt (success or fail) for diagnostics.
        const snippet = res.ok ? "(200 OK)" : (await peekBody(res)).slice(0, 200);
        attempts.push({ url: baseUrl, status: res.status, snippet });
      }

      if (!res.ok) break; // try the next endpoint

      const data = (await res.json()) as {
        items?: RawGotoMessage[];
        messages?: RawGotoMessage[];
        data?: RawGotoMessage[];
        nextPageMarker?: string;
      };
      const items = data.items ?? data.messages ?? data.data ?? [];
      messages.push(...items);
      endpointWorked = true;
      pageMarker = data.nextPageMarker ?? null;
      if (!pageMarker) break;
    }

    if (endpointWorked) {
      return { messages, endpointUsed: baseUrl, attempts };
    }
  }

  // None of the candidates returned 200. Build a diagnostic.
  const summary = attempts
    .map((a) => `${a.url.replace(API, "")} → ${a.status} ${a.snippet}`)
    .join(" | ");
  throw new Error(`No GoTo messaging endpoint succeeded. Tried: ${summary}`);
}

async function peekBody(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

export interface ParsedMessage {
  externalId: string;
  direction: "inbound" | "outbound";
  contactPhone: string | null;
  contactName: string | null;
  trackingNumber: string | null;
  body: string;
  mediaUrls: string[] | null;
  messageDate: string;
}

/**
 * Normalize whatever shape GoTo returned into the same fields our text_messages
 * table expects. Mirrors the webhook-side parser in src/lib/messages/ingest.ts.
 */
export function parseMessageSummary(m: RawGotoMessage): ParsedMessage | null {
  const externalId = String(m.messageId ?? m.id ?? m.conversationId ?? "");
  if (!externalId) return null;

  const direction = String(m.direction ?? "").toUpperCase() === "OUTBOUND"
    ? "outbound"
    : "inbound";

  const fromObj = m.from;
  const toObj = Array.isArray(m.to) ? m.to[0] : m.to;
  const fromRaw = pickPhone(fromObj) ?? (typeof m.fromNumber === "string" ? m.fromNumber : null);
  const toRaw = pickPhone(toObj) ?? (typeof m.toNumber === "string" ? m.toNumber : null);

  const contactPhone = direction === "outbound" ? toRaw : fromRaw;
  const trackingNumber = direction === "outbound" ? fromRaw : toRaw;
  const contactName = pickName(direction === "outbound" ? toObj : fromObj);

  const body = String(m.body ?? m.text ?? "");

  const media = Array.isArray(m.media)
    ? (m.media as Array<{ url?: string } | string>)
        .map((x) => (typeof x === "string" ? x : x?.url ?? ""))
        .filter((u): u is string => !!u)
    : null;

  const messageDate = String(
    m.timestamp ?? m.sentAt ?? m.createdAt ?? new Date().toISOString(),
  );

  return {
    externalId,
    direction,
    contactPhone,
    contactName,
    trackingNumber,
    body,
    mediaUrls: media && media.length ? media : null,
    messageDate,
  };
}

function pickPhone(obj: unknown): string | null {
  if (!obj) return null;
  if (typeof obj === "string") return obj;
  if (typeof obj === "object" && obj !== null) {
    const o = obj as Record<string, unknown>;
    const v = o.number ?? o.phone ?? o.phoneNumber ?? o.value;
    if (typeof v === "string") return v;
  }
  return null;
}

function pickName(obj: unknown): string | null {
  if (!obj || typeof obj !== "object") return null;
  const o = obj as Record<string, unknown>;
  const v = o.name ?? o.displayName;
  return typeof v === "string" ? v : null;
}
