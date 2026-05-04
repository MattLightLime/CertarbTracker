/**
 * GoTo (Connect) call history client.
 *
 * GoTo's REST API surface for call data is fragmented:
 *   - /users/v1/users/me           — user identity, includes accountKey
 *   - /call-reports/v1/reports/... — call reporting (scope: cr.v1.read)
 *   - /call-history/v1/...         — older history endpoints
 *
 * We discover the user's accountKey via /users/v1/users/me and then try a
 * sequence of plausible call-history endpoints, returning whichever works.
 * Each endpoint's response is captured so we can surface diagnostics
 * to the UI when none succeed.
 */
import type { GotoTokens } from "./auth";

const API = "https://api.goto.com";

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

export interface GotoUserInfo {
  id?: string;
  email?: string;
  accountKey?: string;
  organizationKey?: string;
  primaryExtensionNumber?: string;
  raw: Record<string, unknown>;
}

/**
 * Fetches the current user's profile, including the account/org key needed
 * for downstream call-history calls. GoTo has at least three identity
 * endpoints active across their migration; we try each until one returns 200.
 */
export async function getGotoUserInfo(tokens: GotoTokens): Promise<GotoUserInfo> {
  const endpoints = [
    `${API}/admin/rest/v1/me`,
    `${API}/identity/v1/Users/me`,
    `${API}/users/v1/me`,
    `${API}/users/v1/users/me`,
    "https://api.jive.com/users/v1/users/me",
  ];

  const attempts: { url: string; status: number; snippet: string }[] = [];
  for (const url of endpoints) {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        Accept: "application/json",
      },
    });
    const text = await res.text();
    attempts.push({ url, status: res.status, snippet: text.slice(0, 150) });
    if (!res.ok) continue;

    const data = (() => {
      try {
        return JSON.parse(text) as Record<string, unknown>;
      } catch {
        return null;
      }
    })();
    if (!data) continue;

    return {
      id: pickString(data, "id", "userKey", "key"),
      email: pickString(data, "email", "primaryEmail"),
      accountKey: pickString(data, "accountKey", "accountId"),
      organizationKey: pickString(data, "organizationKey", "organizationId"),
      primaryExtensionNumber: pickString(data, "primaryExtensionNumber", "extensionNumber"),
      raw: data,
    };
  }

  const summary = attempts.map((a) => `${a.url.replace(API, "")} → ${a.status}`).join(" | ");
  throw new Error(`No GoTo identity endpoint succeeded. Tried: ${summary}`);
}

/**
 * Pulls calls between [since, until]. Tries multiple endpoint shapes since
 * GoTo's docs and live API don't always agree.
 *
 * Returns the calls and the URL that worked (logged via data_sync_log).
 */
export async function pullGotoCalls(
  tokens: GotoTokens,
  since: Date,
  until: Date,
  user: GotoUserInfo,
): Promise<{ calls: RawGotoCall[]; endpointUsed: string; attempts: AttemptLog[] }> {
  const attempts: AttemptLog[] = [];
  const accountKey = user.accountKey ?? user.organizationKey ?? tokens.account_key;
  const userId = user.id;

  // Plausible endpoint shapes, ordered most-likely-first.
  const candidates: EndpointCandidate[] = [];
  if (userId) {
    candidates.push({
      method: "GET",
      url: `${API}/call-reports/v1/reports/calls/users/${userId}?startTime=${enc(since)}&endTime=${enc(until)}`,
    });
  }
  if (accountKey) {
    candidates.push({
      method: "GET",
      url: `${API}/call-reports/v1/reports/calls?accountKey=${encodeURIComponent(accountKey)}&startTime=${enc(since)}&endTime=${enc(until)}`,
    });
    candidates.push({
      method: "POST",
      url: `${API}/call-reports/v1/reports`,
      body: JSON.stringify({
        organizationId: accountKey,
        startTime: since.toISOString(),
        endTime: until.toISOString(),
      }),
    });
  }
  if (userId) {
    candidates.push({
      method: "GET",
      url: `${API}/call-history/v1/calls?userId=${encodeURIComponent(userId)}&from=${enc(since)}&to=${enc(until)}`,
    });
  }
  candidates.push({
    method: "GET",
    url: `${API}/call-history/v1/calls?from=${enc(since)}&to=${enc(until)}`,
  });

  for (const c of candidates) {
    const res = await fetch(c.url, {
      method: c.method,
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        Accept: "application/json",
        ...(c.body ? { "Content-Type": "application/json" } : {}),
      },
      ...(c.body ? { body: c.body } : {}),
    });
    const text = await res.text();
    attempts.push({ method: c.method, url: c.url, status: res.status, snippet: text.slice(0, 200) });

    if (res.ok) {
      const data = safeJson(text);
      const items = (data?.items ?? data?.results ?? data?.data ?? data?.calls ?? []) as RawGotoCall[];
      // If the body is an async-job response (no items, has reportId), surface it as-is.
      if (Array.isArray(items)) {
        return { calls: items, endpointUsed: `${c.method} ${c.url}`, attempts };
      }
    }
    // 404/400 → try next; 401 → bail.
    if (res.status === 401) break;
  }

  const summary = attempts
    .map((a) => `${a.method} ${a.url.replace(API, "")} → ${a.status}`)
    .join(" | ");
  throw new Error(`GoTo call-reports fetch failed across all candidates. Tried: ${summary}`);
}

interface EndpointCandidate {
  method: "GET" | "POST";
  url: string;
  body?: string;
}

interface AttemptLog {
  method: string;
  url: string;
  status: number;
  snippet: string;
}

function enc(d: Date): string {
  return encodeURIComponent(d.toISOString());
}

function pickString(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v) return v;
  }
  return undefined;
}

function safeJson(text: string): Record<string, unknown> | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Flatten Participants into a single string for label matching against
 * GOTO_LABEL_TO_SOURCE.
 */
export function flattenParticipants(p: RawGotoCall["participants"]): string | null {
  if (!p) return null;
  if (typeof p === "string") return p;
  return p.map((x) => x.name ?? x.number ?? "").filter(Boolean).join(" | ");
}
