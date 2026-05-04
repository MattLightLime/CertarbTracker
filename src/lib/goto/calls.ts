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
 * List all userKeys in an account. The /call-history endpoint silently
 * filters to the authenticated user; we work around that by iterating
 * every user in the org and merging their per-user histories.
 */
export async function listGotoUserKeys(tokens: GotoTokens, accountKey: string): Promise<string[]> {
  const url = `${API}/users/v1/users?accountKey=${encodeURIComponent(accountKey)}&pageSize=500`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${tokens.access_token}`,
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GoTo /users/v1/users failed (${res.status}): ${text.slice(0, 300)}`);
  }
  const data = (await res.json()) as { items?: Array<{ userKey?: string }> };
  return (data.items ?? []).map((u) => u.userKey).filter((k): k is string => !!k);
}

/**
 * Pull a single user's call history with pagination. Returns all legs.
 */
async function pullCallsForUser(
  tokens: GotoTokens,
  accountKey: string,
  userKey: string,
  since: Date,
  until: Date,
): Promise<RawGotoCall[]> {
  const all: RawGotoCall[] = [];
  let pageMarker: string | null = null;
  const MAX_PAGES = 100;

  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(`${API}/call-history/v1/calls`);
    url.searchParams.set("accountKey", accountKey);
    url.searchParams.set("userKey", userKey);
    url.searchParams.set("from", since.toISOString());
    url.searchParams.set("to", until.toISOString());
    url.searchParams.set("pageSize", "100");
    if (pageMarker) url.searchParams.set("pageMarker", pageMarker);

    const res = await fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        Accept: "application/json",
      },
    });
    if (!res.ok) break;
    const data = (await res.json()) as { items?: RawGotoCall[]; nextPageMarker?: string };
    const items = data.items ?? [];
    all.push(...items);
    pageMarker = data.nextPageMarker ?? null;
    if (!pageMarker) break;
  }
  return all;
}

/**
 * Pulls calls between [since, until] across ALL users in the account.
 * Deduped by originatorId — for queue calls that ring multiple users,
 * we keep the leg that actually answered (has answerTime).
 */
export async function pullGotoCalls(
  tokens: GotoTokens,
  since: Date,
  until: Date,
  user: GotoUserInfo,
): Promise<{ calls: RawGotoCall[]; endpointUsed: string; attempts: AttemptLog[] }> {
  const accountKey = (user.accountKey ?? user.organizationKey ?? tokens.account_key)?.trim();
  if (!accountKey) {
    throw new Error("Cannot pull GoTo calls: no accountKey from /users/v1/me discovery");
  }

  const userKeys = await listGotoUserKeys(tokens, accountKey);
  if (userKeys.length === 0) {
    throw new Error("No users found on GoTo account");
  }

  type UserPullResult =
    | { ok: true; userKey: string; calls: RawGotoCall[] }
    | { ok: false; userKey: string; error: string };

  // Pull each user's call legs in parallel (5 at a time so we don't hammer rate limits).
  const allLegs: RawGotoCall[] = [];
  const userErrors: Array<{ userKey: string; error: string }> = [];
  const CONCURRENCY = 5;
  for (let i = 0; i < userKeys.length; i += CONCURRENCY) {
    const batch = userKeys.slice(i, i + CONCURRENCY);
    const results: UserPullResult[] = await Promise.all(
      batch.map(async (uk): Promise<UserPullResult> => {
        try {
          const calls = await pullCallsForUser(tokens, accountKey, uk, since, until);
          return { ok: true, userKey: uk, calls };
        } catch (err) {
          return { ok: false, userKey: uk, error: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
    for (const r of results) {
      if (r.ok) allLegs.push(...r.calls);
      else userErrors.push({ userKey: r.userKey, error: r.error });
    }
  }

  // Dedupe by originatorId. For queue calls that rang multiple users, keep
  // the leg that has answerTime set (the one that actually answered).
  const byOriginator = new Map<string, RawGotoCall>();
  for (const leg of allLegs) {
    const oid = leg.originatorId ?? leg.legId;
    if (!oid) continue;
    const existing = byOriginator.get(oid);
    if (!existing) {
      byOriginator.set(oid, leg);
      continue;
    }
    // Prefer the leg that actually answered.
    const existingAnswered = !!existing.answerTime;
    const candidateAnswered = !!leg.answerTime;
    if (!existingAnswered && candidateAnswered) {
      byOriginator.set(oid, leg);
    } else if (existingAnswered === candidateAnswered) {
      // Tie-break: prefer the leg with longer duration (often the answered one).
      const existingDur = existing.duration ?? 0;
      const candidateDur = leg.duration ?? 0;
      if (candidateDur > existingDur) byOriginator.set(oid, leg);
    }
  }

  return {
    calls: [...byOriginator.values()],
    endpointUsed: `per-user iteration over ${userKeys.length} users (${allLegs.length} legs → ${byOriginator.size} unique calls)`,
    attempts: userErrors.map((e) => ({
      method: "GET",
      url: `userKey=${e.userKey}`,
      status: 0,
      snippet: e.error,
    })),
  };
}

interface AttemptLog {
  method: string;
  url: string;
  status: number;
  snippet: string;
}

function pickString(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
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
