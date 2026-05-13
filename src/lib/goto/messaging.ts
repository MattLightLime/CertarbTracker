/**
 * GoTo Connect messaging (SMS/MMS) history client.
 *
 * Endpoint: GET /messaging/v1/messages
 * Reference: https://developer.goto.com/GoToConnect/#tag/Message/paths/~1messaging~1v1~1messages/get
 *
 * IMPORTANT: this API is conversation-scoped, not date-scoped. Every request
 * requires BOTH:
 *   - ownerPhoneNumber   = one of OUR GoTo numbers
 *   - contactPhoneNumbers = comma-separated list of the customer phones we
 *                           want the conversation history with
 *
 * So the sync model is:
 *   1. Enumerate every GoTo line we own (lead_sources.goto_number ∪
 *      tracking_numbers where source matches goto).
 *   2. Enumerate every contact phone we already know about (callers we've
 *      logged, leads, prior texts).
 *   3. For each owner, batch the contacts and fetch their conversation slice
 *      bounded by [since, until].
 *
 * Consequence: this sync only pulls messages with contacts we've seen via
 * another channel first. NEW inbound texters arrive via the webhook
 * (src/app/api/webhooks/goto/route.ts → src/lib/messages/ingest.ts). The
 * sync is the safety net for missed webhook deliveries, not the primary
 * intake for cold leads.
 */
import type { GotoTokens } from "./auth";

const API = "https://api.goto.com";
const MESSAGES_PATH = "/messaging/v1/messages";

export interface RawGotoMessage {
  id?: string;
  messageId?: string;
  conversationId?: string;
  direction?: string; // INBOUND | OUTBOUND
  body?: string;
  text?: string;
  from?: { name?: string; number?: string } | string;
  to?: Array<{ name?: string; number?: string } | string> | { name?: string; number?: string } | string;
  fromNumber?: string;
  toNumber?: string;
  ownerPhoneNumber?: string;
  contactPhoneNumber?: string;
  timestamp?: string;
  createdAt?: string;
  sentAt?: string;
  media?: Array<{ url?: string } | string>;
  [k: string]: unknown;
}

export interface PullAttempt {
  ownerPhone: string;
  contactCount: number;
  status: number;
  snippet: string;
  pages: number;
}

export interface ResponseShapeSample {
  ownerPhone: string;
  contactCount: number;
  topLevelKeys: string[];
  firstItemKeys: string[] | null;
  rawSnippet: string;
}

export interface ListMessagesResult {
  messages: RawGotoMessage[];
  attempts: PullAttempt[];
  endpointUsed: string;
  // First non-empty (or last empty) response captured for shape verification.
  // Lives in data_sync_log error_details so we can confirm we're parsing
  // the response correctly when the sync returns 0 messages.
  shapeSample: ResponseShapeSample | null;
}

/**
 * Convert a 10-digit normalized phone to GoTo's expected E.164 (+1XXXXXXXXXX).
 * Returns null if not 10 digits.
 */
function toE164(normalized: string | null | undefined): string | null {
  if (!normalized) return null;
  const digits = normalized.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

// One contact per request. GoTo's API rejected both CSV and repeated-key
// encodings of `contactPhoneNumbers` with the same 400 ("parameter must be
// valid"), so even though the param is plural we treat it as singular.
const CONTACT_BATCH = 1;

/**
 * Pull every message in [since, until] between each of our owner numbers
 * and the supplied contact set. Caller is responsible for assembling the
 * contact list (typically: all known phones from call_records + leads +
 * text_messages).
 */
export async function listGotoMessages(
  tokens: GotoTokens,
  accountKey: string,
  ownerPhonesNormalized: string[],
  contactPhonesNormalized: string[],
  since: Date,
  until: Date,
): Promise<ListMessagesResult> {
  const ownerE164s = ownerPhonesNormalized
    .map(toE164)
    .filter((p): p is string => !!p);
  const contactE164s = contactPhonesNormalized
    .map(toE164)
    .filter((p): p is string => !!p);

  const attempts: PullAttempt[] = [];
  const all: RawGotoMessage[] = [];

  if (ownerE164s.length === 0) {
    throw new Error(
      "No GoTo owner phone numbers configured. Add at least one number to lead_sources.goto_number or the tracking_numbers table.",
    );
  }
  if (contactE164s.length === 0) {
    return { messages: [], attempts: [], endpointUsed: MESSAGES_PATH, shapeSample: null };
  }

  const owners = [...new Set(ownerE164s)];
  const contacts = [...new Set(contactE164s)];

  // Keep the FIRST successful response's shape regardless of whether it had
  // any items — that tells us whether the parser is finding messages or
  // whether the response uses unexpected field names.
  let shapeSample: ResponseShapeSample | null = null;

  for (const owner of owners) {
    for (let i = 0; i < contacts.length; i += CONTACT_BATCH) {
      const batch = contacts.slice(i, i + CONTACT_BATCH);
      const { items, status, snippet, pages, firstShape } = await pullOwnerBatch(
        tokens,
        accountKey,
        owner,
        batch,
        since,
        until,
      );
      attempts.push({
        ownerPhone: owner,
        contactCount: batch.length,
        status,
        snippet,
        pages,
      });
      all.push(...items);
      if (!shapeSample && firstShape) {
        shapeSample = { ownerPhone: owner, contactCount: batch.length, ...firstShape };
      }
    }
  }

  return { messages: all, attempts, endpointUsed: MESSAGES_PATH, shapeSample };
}

async function pullOwnerBatch(
  tokens: GotoTokens,
  accountKey: string,
  ownerPhone: string,
  contactPhones: string[],
  since: Date,
  until: Date,
): Promise<{
  items: RawGotoMessage[];
  status: number;
  snippet: string;
  pages: number;
  firstShape: { topLevelKeys: string[]; firstItemKeys: string[] | null; rawSnippet: string } | null;
}> {
  const items: RawGotoMessage[] = [];
  let pageMarker: string | null = null;
  const MAX_PAGES = 50;
  let lastStatus = 0;
  let lastSnippet = "";
  let pageCount = 0;
  let firstShape:
    | { topLevelKeys: string[]; firstItemKeys: string[] | null; rawSnippet: string }
    | null = null;

  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(`${API}${MESSAGES_PATH}`);
    url.searchParams.set("accountKey", accountKey);
    url.searchParams.set("ownerPhoneNumber", ownerPhone);
    // GoTo rejected both CSV ("+1...,+1...") and repeated-key encodings of
    // contactPhoneNumbers with the same 400. With CONTACT_BATCH=1 we only
    // ever send a single contact — kept the loop for symmetry / future-
    // proofing if the API later accepts multiple per request.
    for (const cp of contactPhones) {
      url.searchParams.append("contactPhoneNumbers", cp);
    }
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
    lastStatus = res.status;
    pageCount = page + 1;
    if (!res.ok) {
      lastSnippet = (await peekBody(res)).slice(0, 250);
      break;
    }
    const rawText = await res.text();
    const data = (() => {
      try {
        return JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        return {} as Record<string, unknown>;
      }
    })();

    // Capture response shape on the first successful page.
    if (page === 0 && !firstShape) {
      const keys = Object.keys(data);
      // Find an array-valued field (likely the items list) and sample its first
      // element's keys, so we can see if the API uses something other than
      // items/messages/data.
      let arrayField: { key: string; first: unknown } | null = null;
      for (const k of keys) {
        const v = (data as Record<string, unknown>)[k];
        if (Array.isArray(v)) {
          arrayField = { key: k, first: v[0] ?? null };
          break;
        }
      }
      firstShape = {
        topLevelKeys: keys,
        firstItemKeys:
          arrayField && arrayField.first && typeof arrayField.first === "object"
            ? Object.keys(arrayField.first as Record<string, unknown>)
            : null,
        rawSnippet: rawText.slice(0, 400),
      };
    }

    const batch =
      ((data as { items?: RawGotoMessage[] }).items ??
        (data as { messages?: RawGotoMessage[] }).messages ??
        (data as { data?: RawGotoMessage[] }).data ??
        (data as { records?: RawGotoMessage[] }).records ??
        (data as { results?: RawGotoMessage[] }).results ??
        []) as RawGotoMessage[];
    items.push(...batch);
    if (page === 0) lastSnippet = `(200, ${batch.length} on page 1, keys=[${(firstShape?.topLevelKeys ?? []).join(",")}])`;
    pageMarker =
      ((data as { nextPageMarker?: string }).nextPageMarker ??
        (data as { nextCursor?: string }).nextCursor ??
        (data as { nextPage?: string }).nextPage ??
        null) as string | null;
    if (!pageMarker) break;
  }

  return { items, status: lastStatus, snippet: lastSnippet, pages: pageCount, firstShape };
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

export function parseMessageSummary(m: RawGotoMessage): ParsedMessage | null {
  const externalId = String(m.messageId ?? m.id ?? m.conversationId ?? "");
  if (!externalId) return null;

  const direction = String(m.direction ?? "").toUpperCase() === "OUTBOUND"
    ? "outbound"
    : "inbound";

  // Prefer the explicit owner/contact fields if the API exposes them
  // (response shape currently unknown — these are best-guess names).
  const ownerExplicit = (typeof m.ownerPhoneNumber === "string" ? m.ownerPhoneNumber : null);
  const contactExplicit = (typeof m.contactPhoneNumber === "string" ? m.contactPhoneNumber : null);

  let contactPhone: string | null = contactExplicit;
  let trackingNumber: string | null = ownerExplicit;
  let contactName: string | null = null;

  if (!contactPhone || !trackingNumber) {
    const fromObj = m.from;
    const toObj = Array.isArray(m.to) ? m.to[0] : m.to;
    const fromRaw = pickPhone(fromObj) ?? (typeof m.fromNumber === "string" ? m.fromNumber : null);
    const toRaw = pickPhone(toObj) ?? (typeof m.toNumber === "string" ? m.toNumber : null);
    contactPhone = contactPhone ?? (direction === "outbound" ? toRaw : fromRaw);
    trackingNumber = trackingNumber ?? (direction === "outbound" ? fromRaw : toRaw);
    contactName = pickName(direction === "outbound" ? toObj : fromObj);
  }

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
