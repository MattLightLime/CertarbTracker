/**
 * GoTo Connect message-reports BFF client.
 *
 * Endpoint discovered via the GoTo portal's DevTools — it's the GraphQL BFF
 * behind the portal's "inbound messages report" (the one that looks like the
 * call log):
 *
 *   POST https://api.jive.com/message-reports-bff/v1/graphql
 *   header: x-jive-organization-id: <pbx/org id>
 *
 * Crucially this is ORG-SCOPED, not per-line. It sidesteps the per-line 403
 * wall that killed the /messaging/v1/conversations + /messages read API, and
 * it doesn't depend on the (broken) webhook channel. Our OAuth token can hit
 * it directly — confirmed via /api/debug/goto-message-reports-test.
 *
 * The `reports` query returns message METADATA per row (who/when/direction/
 * status/channel) — not the message body text. That mirrors the call log: a
 * log, not transcripts.
 */
import type { GotoTokens } from "./auth";
import { normalizePhone } from "@/lib/utils/phone";

const BFF_URL = "https://api.jive.com/message-reports-bff/v1/graphql";

// Exact field selection the portal's "reports" query uses.
const REPORTS_QUERY = `query reports($request: ListReportsRequest!) {
  reports(listReportsRequest: $request) {
    matchCount
    totalCount
    items {
      id
      conversationId
      date
      direction
      source
      author
      owner
      ownerParticipantUserNames
      destinations
      deliveryStatusGroup
      isSpam
      channel
    }
  }
}`;

export interface MessageReportItem {
  id: string;
  conversationId?: string | null;
  date?: string | number | null;
  direction?: string | null; // "IN" | "OUT"
  source?: string | null; // "SMS" | "MMS"
  author?: string | null; // sender phone (E.164)
  owner?: string | null; // our GoTo line (E.164)
  ownerParticipantUserNames?: string[] | string | null;
  destinations?: string[] | string | null; // recipient phone(s)
  deliveryStatusGroup?: string | null;
  isSpam?: boolean | null;
  channel?: string | null;
}

export interface MessageReportsPage {
  matchCount: number;
  totalCount: number;
  items: MessageReportItem[];
}

/**
 * Fetch one page of the message-reports `reports` query. `page` is 0-indexed.
 * Throws on HTTP error or GraphQL `errors` so the sync's catch surfaces it.
 */
export async function fetchMessageReportsPage(
  tokens: GotoTokens,
  orgId: string,
  from: Date,
  to: Date,
  page: number,
  pageSize: number,
): Promise<MessageReportsPage> {
  const body = {
    operationName: "reports",
    variables: {
      request: {
        messageGroupBy: "UNGROUPED",
        filters: {
          from: from.toISOString(),
          to: to.toISOString(),
          direction: null,
          isSpam: null,
          sources: [],
          participantTouchpoints: [],
          participantNames: [],
          hasAttachment: null,
          isGroupMessage: null,
          deliveryStatusGroups: [],
        },
        sort: "-date",
        pageSize,
        page,
      },
    },
    query: REPORTS_QUERY,
  };

  const res = await fetch(BFF_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tokens.access_token}`,
      "Content-Type": "application/json",
      "x-jive-organization-id": orgId,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`message-reports BFF ${res.status}: ${text.slice(0, 300)}`);
  }
  const json = JSON.parse(text) as {
    data?: { reports?: MessageReportsPage };
    errors?: Array<{ message: string }>;
  };
  if (json.errors && json.errors.length) {
    throw new Error(
      `message-reports GraphQL error: ${json.errors.map((e) => e.message).join("; ")}`,
    );
  }
  const reports = json.data?.reports;
  return {
    matchCount: reports?.matchCount ?? 0,
    totalCount: reports?.totalCount ?? 0,
    items: reports?.items ?? [],
  };
}

/**
 * Normalize a reports item into the customer-side + our-side phones.
 *
 * `owner` is always our GoTo line. Direction is inferred from the phones, NOT
 * the `direction` enum — that enum proved unreliable (every row came back
 * "inbound" on the first real sync). If the message's `author` IS the owner
 * line, we sent it → outbound, and the customer is in `destinations`.
 * Otherwise the author is the customer → inbound.
 */
export function parseMessageReportItem(item: MessageReportItem): {
  externalId: string;
  direction: "inbound" | "outbound";
  contactPhone: string | null;
  trackingNumber: string | null;
  messageDate: string;
  source: string | null;
} {
  const destFirst = Array.isArray(item.destinations)
    ? (item.destinations[0] ?? null)
    : (item.destinations ?? null);

  const ownerNorm = normalizePhone(item.owner ?? null);
  const authorNorm = normalizePhone(item.author ?? null);

  // Phone-based direction inference (the enum is unreliable). Fall back to the
  // enum only when we can't compare author vs owner.
  let direction: "inbound" | "outbound";
  if (authorNorm && ownerNorm) {
    direction = authorNorm === ownerNorm ? "outbound" : "inbound";
  } else {
    const enumDir = String(item.direction ?? "").toUpperCase();
    direction = enumDir.startsWith("OUT") || enumDir === "SENT" ? "outbound" : "inbound";
  }

  // Customer side = whichever end isn't our owner line.
  const contactPhone = direction === "outbound" ? destFirst : (item.author ?? null);
  const trackingNumber = item.owner ?? null;

  // `date` is ISO in the portal payload; tolerate epoch millis defensively.
  let messageDate = new Date().toISOString();
  if (item.date != null) {
    const d = new Date(item.date);
    if (!Number.isNaN(d.getTime())) messageDate = d.toISOString();
  }

  return {
    externalId: String(item.id),
    direction,
    contactPhone,
    trackingNumber,
    messageDate,
    source: item.source ?? null,
  };
}
