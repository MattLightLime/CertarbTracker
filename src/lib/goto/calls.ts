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

/**
 * GoTo call-history/v1/calls response shape (per actual API output, 2026):
 *
 *   legId             — unique per call leg (use as external_id)
 *   originatorId      — usually equal to legId for the originating leg
 *   caller            — { name, number }: the LOCAL extension's view (Matt's 010004)
 *   callee            — { name, number }: the OTHER party
 *   direction         — "INBOUND" | "OUTBOUND" (uppercase)
 *   startTime         — ISO-8601
 *   answerTime        — ISO-8601, omitted for unanswered
 *   duration          — milliseconds(!)
 *   hangupCause       — numeric SIP cause code
 *   ownerPhoneNumber  — DID/line that owns this leg (used for source attribution)
 *
 * For INBOUND calls, `callee.number` is the EXTERNAL caller's number — that's
 * what we record as the lead's phone. `caller.number` is the local extension.
 */
export interface RawGotoCall {
  legId?: string;
  id?: string; // older API shape
  originatorId?: string;
  startTime?: string;
  endTime?: string;
  answerTime?: string;
  duration?: number;
  direction?: string;
  caller?: { name?: string; number?: string };
  callee?: { name?: string; number?: string };
  ownerPhoneNumber?: string;
  hangupCause?: number;
  // Older v2 fields kept for backwards compat with future variations:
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

    // /users/v1/me returns { items: [{ accountKey, ... }] } — flatten it.
    const items = data.items as unknown;
    const flat: Record<string, unknown> =
      Array.isArray(items) && items.length > 0 && typeof items[0] === "object" && items[0] !== null
        ? { ...(items[0] as Record<string, unknown>), ...data }
        : data;

    // SCIM-style "accounts" array on /identity/v1/Users/me — first one wins.
    const accountsExt = (flat["urn:scim:schemas:extension:getgo:1.0"] as
      | { accounts?: Array<{ value?: string }> }
      | undefined)?.accounts;
    const accountKeyFromScim =
      accountsExt && accountsExt.length > 0 ? accountsExt[0]?.value : undefined;

    // Nested organization.id (visible on /users/v1/lines).
    const orgObj = flat.organization as { id?: string; name?: string } | undefined;

    const accountKey =
      pickString(flat, "accountKey", "accountId") ?? accountKeyFromScim?.trim();
    if (!accountKey) continue; // try next endpoint

    return {
      id: pickString(flat, "id", "userKey", "key"),
      email: pickString(flat, "email", "primaryEmail", "userName"),
      accountKey,
      organizationKey: orgObj?.id?.trim() ?? pickString(flat, "organizationKey", "organizationId"),
      primaryExtensionNumber: pickString(flat, "primaryExtensionNumber", "extensionNumber", "number"),
      raw: data,
    };
  }

  const summary = attempts.map((a) => `${a.url.replace(API, "")} → ${a.status}`).join(" | ");
  throw new Error(`No GoTo identity endpoint succeeded. Tried: ${summary}`);
}

/**
 * Pulls calls between [since, until]. Tries multiple endpoint shapes since
 * GoTo's docs and live API don't always agree.
 */
export async function pullGotoCalls(
  tokens: GotoTokens,
  since: Date,
  until: Date,
  user: GotoUserInfo,
): Promise<{ calls: RawGotoCall[]; endpointUsed: string; attempts: AttemptLog[] }> {
  const attempts: AttemptLog[] = [];
  const accountKey = (user.accountKey ?? user.organizationKey ?? tokens.account_key)?.trim();
  const userId = user.id?.trim();
  const startIso = since.toISOString();
  const endIso = until.toISOString();
  const sIso = enc(since);
  const eIso = enc(until);

  // The scope on issued tokens is "cr.v1.read", which historically maps to
  // /call-reports/v1 paths but newer accounts may use /cr/v1. Try both.
  const candidates: EndpointCandidate[] = [];

  // Most likely: /call-history/v1/calls expects accountKey + from/to as
  // query params (the API explicitly told us "accountKey is mandatory").
  if (accountKey) {
    candidates.push({
      method: "GET",
      url: `${API}/call-history/v1/calls?accountKey=${encodeURIComponent(accountKey)}&from=${sIso}&to=${eIso}`,
    });
    candidates.push({
      method: "GET",
      url: `${API}/call-history/v1/calls?accountKey=${encodeURIComponent(accountKey)}&startTime=${sIso}&endTime=${eIso}`,
    });
  }

  if (userId) {
    // /call-history/v1 — the most commonly-live endpoint, parameters vary.
    candidates.push({ method: "GET", url: `${API}/call-history/v1/users/${userId}/calls?from=${sIso}&to=${eIso}` });
    candidates.push({ method: "GET", url: `${API}/call-history/v1/users/${userId}/calls?startTime=${sIso}&endTime=${eIso}` });
    candidates.push({ method: "GET", url: `${API}/call-history/v1/calls?userKey=${encodeURIComponent(userId)}&from=${sIso}&to=${eIso}` });
    candidates.push({ method: "GET", url: `${API}/call-history/v1/calls?userId=${encodeURIComponent(userId)}&startTime=${sIso}&endTime=${eIso}` });
    // /cr/v1 — short form matching the scope name.
    candidates.push({ method: "GET", url: `${API}/cr/v1/users/${userId}/calls?from=${sIso}&to=${eIso}` });
    candidates.push({ method: "GET", url: `${API}/cr/v1/calls?userId=${encodeURIComponent(userId)}&from=${sIso}&to=${eIso}` });
  }

  if (accountKey) {
    candidates.push({ method: "GET", url: `${API}/call-history/v1/accounts/${encodeURIComponent(accountKey)}/calls?from=${sIso}&to=${eIso}` });
    candidates.push({ method: "GET", url: `${API}/cr/v1/accounts/${encodeURIComponent(accountKey)}/calls?from=${sIso}&to=${eIso}` });
  }

  // Last resort: no path-binding, just date range.
  candidates.push({ method: "GET", url: `${API}/call-history/v1/calls?from=${sIso}&to=${eIso}` });
  candidates.push({ method: "GET", url: `${API}/cr/v1/calls?from=${sIso}&to=${eIso}` });

  // Async report POST — only works with write scope, almost certainly 403 on read-only token.
  if (accountKey) {
    candidates.push({
      method: "POST",
      url: `${API}/call-reports/v1/reports`,
      body: JSON.stringify({ organizationId: accountKey, startTime: startIso, endTime: endIso }),
    });
  }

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
    attempts.push({ method: c.method, url: c.url, status: res.status, snippet: text.slice(0, 400) });

    if (res.ok) {
      const data = safeJson(text);
      const items = (data?.items ?? data?.results ?? data?.data ?? data?.calls ?? []) as RawGotoCall[];
      if (Array.isArray(items)) {
        return { calls: items, endpointUsed: `${c.method} ${c.url}`, attempts };
      }
    }
    if (res.status === 401) break;
  }

  // On full failure, surface the 400-class bodies — those usually describe
  // exactly what params GoTo expected. Prefer 400/422 over 404/403.
  const interesting = attempts
    .filter((a) => a.status === 400 || a.status === 422)
    .slice(0, 2);
  const summary = attempts
    .map((a) => `${a.method} ${a.url.replace(API, "")} → ${a.status}`)
    .join(" | ");
  const detail = interesting.length
    ? ` Diagnostics from 400-class: ${interesting.map((a) => a.snippet).join(" || ")}`
    : "";
  throw new Error(`GoTo call-reports fetch failed across all candidates. Tried: ${summary}.${detail}`);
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
    if (typeof v === "string" && v.trim()) return v.trim();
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
