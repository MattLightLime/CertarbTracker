/**
 * GoTo Call Reports v2 API client.
 *
 * Docs: https://developer.goto.com/Call-Reports-v2/
 *
 * The /reports endpoint returns paginated call records for an account.
 * Field names vary slightly between API versions and account types — this
 * code reads defensively, accepting common shapes.
 */
import type { GotoTokens } from "./auth";

const API_BASE = "https://api.goto.com/call-reports/v2";

export interface RawGotoCall {
  id: string;
  startTime: string;
  endTime?: string;
  duration?: number;
  direction?: string;
  callerNumber?: string;
  callerName?: string;
  callerCity?: string;
  callerState?: string;
  calledNumber?: string;
  calledName?: string;
  participants?: string | Array<{ name?: string; number?: string; type?: string }>;
  recordingUrl?: string;
  result?: string;
}

/**
 * Pulls all calls between `since` and `until` (ISO8601). Auto-paginates.
 */
export async function pullGotoCalls(
  tokens: GotoTokens,
  since: Date,
  until: Date,
): Promise<RawGotoCall[]> {
  const accountKey = tokens.account_key;
  if (!accountKey) {
    throw new Error("GoTo account_key missing — set GOTO_ACCOUNT_KEY env var");
  }

  const all: RawGotoCall[] = [];
  let cursor: string | null = null;
  let page = 0;
  const MAX_PAGES = 50; // safety cap

  do {
    const url = new URL(`${API_BASE}/reports`);
    url.searchParams.set("accountKey", accountKey);
    url.searchParams.set("startTime", since.toISOString());
    url.searchParams.set("endTime", until.toISOString());
    url.searchParams.set("pageSize", "100");
    if (cursor) url.searchParams.set("pageMarker", cursor);

    const res = await fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        Accept: "application/json",
      },
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`GoTo call-reports fetch failed (${res.status}): ${text.slice(0, 500)}`);
    }
    const data = JSON.parse(text) as {
      items?: RawGotoCall[];
      results?: RawGotoCall[];
      nextPageMarker?: string;
    };
    const items = data.items ?? data.results ?? [];
    all.push(...items);
    cursor = data.nextPageMarker ?? null;
    page += 1;
  } while (cursor && page < MAX_PAGES);

  return all;
}

/**
 * Extract a Participants string the way the spec describes — a freeform
 * label like "TM HURRICANE YARD SIGNS" used for source attribution.
 *
 * The API may return participants as a delimited string OR an array of
 * objects. We flatten to a single uppercase string for label matching.
 */
export function flattenParticipants(p: RawGotoCall["participants"]): string | null {
  if (!p) return null;
  if (typeof p === "string") return p;
  return p.map((x) => x.name ?? x.number ?? "").filter(Boolean).join(" | ");
}
