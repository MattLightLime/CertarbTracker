/**
 * CallRail API client.
 *
 * Docs: https://apidocs.callrail.com/
 *
 * Auth: account-scoped API token. Each CallRail Account has its own token —
 * generate at app.callrail.com → Account Settings → Integrations → API.
 *
 * For multi-account setups, store tokens in CALLRAIL_API_TOKENS env var as
 * JSON: [{ "name": "...", "token": "..." }, ...]
 *
 * Hierarchy: Account → Companies → Trackers (tracking phone numbers).
 * The token gives access to one Account; calling /a/{account_id}/... lists
 * everything under that account.
 */

const API_BASE = "https://api.callrail.com/v3";

export interface CallRailAccountConfig {
  name: string;
  token: string;
  /** Optional lead_sources.slug — every call from this account attributes
   * here unless the call's tracking_phone_number specifically maps to a
   * different source via lead_sources.callrail_number. */
  source_slug?: string;
}

export interface CallRailAccount {
  id: string;
  name: string;
  outbound_recording_enabled: boolean;
  hipaa_account: boolean;
  numeric_id: number;
}

export interface CallRailCompany {
  id: string;
  name: string;
  status: string;
  created_at: string;
  time_zone: string;
}

export interface CallRailTracker {
  id: string;
  name: string;
  type: string;
  status: string;
  destination_number: string;
  tracking_numbers: string[];
  whisper_message: string | null;
  company: { id: string; name: string };
}

export interface CallRailCall {
  id: string;
  answered: boolean;
  business_phone_number: string | null;
  customer_city: string | null;
  customer_country: string | null;
  customer_name: string | null;
  customer_phone_number: string | null;
  customer_state: string | null;
  direction: "inbound" | "outbound";
  duration: number | null;
  recording: string | null;
  recording_duration: number | null;
  start_time: string;
  tracking_phone_number: string | null;
  voicemail: boolean;
  agent_email?: string | null;
  campaign?: string | null;
  source?: string | null;
  source_name?: string | null;
  medium?: string | null;
  keywords?: string | null;
  landing_page_url?: string | null;
  referrer?: string | null;
  referrer_domain?: string | null;
  utm_source?: string | null;
  utm_medium?: string | null;
  utm_campaign?: string | null;
  utm_term?: string | null;
  utm_content?: string | null;
  // Set by client wrapper
  _company?: { id: string; name: string };
  _account?: { id: string; name: string };
}

/**
 * Parse the CALLRAIL_API_TOKENS env var into a list of accounts.
 * Returns [] if the env var is missing/malformed.
 */
export function loadCallRailAccounts(): CallRailAccountConfig[] {
  const raw = process.env.CALLRAIL_API_TOKENS?.trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e: unknown): e is CallRailAccountConfig =>
        !!e &&
        typeof e === "object" &&
        typeof (e as { name?: unknown }).name === "string" &&
        typeof (e as { token?: unknown }).token === "string",
    );
  } catch {
    return [];
  }
}

async function callRailFetch<T>(
  token: string,
  path: string,
  searchParams: Record<string, string> = {},
): Promise<T> {
  const url = new URL(`${API_BASE}${path}`);
  for (const [k, v] of Object.entries(searchParams)) {
    url.searchParams.set(k, v);
  }
  const res = await fetch(url.toString(), {
    headers: {
      Authorization: `Token token=${token}`,
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`CallRail ${path} → ${res.status}: ${text.slice(0, 300)}`);
  }
  return (await res.json()) as T;
}

/**
 * Lists every account a token can see (usually just one — the one the token
 * was minted for). Useful to discover the account_id for subsequent calls.
 */
export async function listAccounts(token: string): Promise<CallRailAccount[]> {
  const data = await callRailFetch<{ accounts: CallRailAccount[] }>(
    token,
    "/a.json",
    { per_page: "100" },
  );
  return data.accounts ?? [];
}

export async function listCompanies(
  token: string,
  accountId: string,
): Promise<CallRailCompany[]> {
  const data = await callRailFetch<{ companies: CallRailCompany[] }>(
    token,
    `/a/${accountId}/companies.json`,
    { per_page: "250" },
  );
  return data.companies ?? [];
}

export async function listTrackers(
  token: string,
  accountId: string,
  companyId?: string,
): Promise<CallRailTracker[]> {
  const all: CallRailTracker[] = [];
  let page = 1;
  while (page < 50) {
    const data = await callRailFetch<{
      trackers: CallRailTracker[];
      total_pages?: number;
    }>(token, `/a/${accountId}/trackers.json`, {
      per_page: "250",
      page: String(page),
      ...(companyId ? { company_id: companyId } : {}),
    });
    const items = data.trackers ?? [];
    all.push(...items);
    if (items.length < 250 || (data.total_pages && page >= data.total_pages)) break;
    page += 1;
  }
  return all;
}

/**
 * Lists calls in [startDate, endDate] for a given account/company.
 * Both dates are formatted as YYYY-MM-DD per CallRail's API expectations.
 * Auto-paginates.
 */
export async function listCalls(
  token: string,
  accountId: string,
  options: {
    startDate: string; // YYYY-MM-DD
    endDate: string;   // YYYY-MM-DD
    companyId?: string;
    fields?: string;   // comma-separated optional fields
  },
): Promise<CallRailCall[]> {
  const all: CallRailCall[] = [];
  let page = 1;
  while (page < 100) {
    const data = await callRailFetch<{
      calls: CallRailCall[];
      total_pages?: number;
      page?: number;
    }>(token, `/a/${accountId}/calls.json`, {
      start_date: options.startDate,
      end_date: options.endDate,
      per_page: "250",
      page: String(page),
      ...(options.companyId ? { company_id: options.companyId } : {}),
      ...(options.fields ? { fields: options.fields } : {}),
    });
    const items = data.calls ?? [];
    all.push(...items);
    if (items.length < 250 || (data.total_pages && page >= data.total_pages)) break;
    page += 1;
  }
  return all;
}

// ---------------------------------------------------------------------------
// Text messages
// ---------------------------------------------------------------------------

/** One message inside a CallRail text conversation. */
export interface CallRailTextMessage {
  id?: string;
  direction?: "incoming" | "outgoing" | string;
  content?: string | null;
  created_at?: string;
}

/**
 * A CallRail text-message conversation (a thread with one customer on one
 * tracking number). Fields are loosely typed — CallRail's payload varies and
 * we store the whole thing in raw_payload, so the sync reads defensively.
 */
export interface CallRailTextConversation {
  id: string;
  company_id?: string;
  initial_tracker_id?: string;
  current_tracker_id?: string;
  customer_name?: string | null;
  customer_phone_number?: string | null;
  formatted_customer_phone_number?: string | null;
  tracking_phone_number?: string | null;
  formatted_tracking_number?: string | null;
  formatted_initial_tracker_number?: string | null;
  formatted_current_tracker_number?: string | null;
  last_message_at?: string;
  recent_message?: string | null;
  company_time_zone?: string;
  state?: string;
  messages?: CallRailTextMessage[];
  // Set by the client wrapper.
  _account?: { id: string; name: string };
}

/**
 * Lists text-message conversations in [startDate, endDate] for an account.
 * Auto-paginates. Each conversation carries a nested `messages` array (the
 * full thread). Dates are YYYY-MM-DD per CallRail's API.
 */
export async function listTextMessages(
  token: string,
  accountId: string,
  options: {
    startDate: string; // YYYY-MM-DD
    endDate: string; // YYYY-MM-DD
    companyId?: string;
  },
): Promise<CallRailTextConversation[]> {
  const all: CallRailTextConversation[] = [];
  let page = 1;
  while (page < 100) {
    const data = await callRailFetch<{
      conversations?: CallRailTextConversation[];
      text_messages?: CallRailTextConversation[];
      total_pages?: number;
      page?: number;
    }>(token, `/a/${accountId}/text-messages.json`, {
      start_date: options.startDate,
      end_date: options.endDate,
      per_page: "250",
      page: String(page),
      ...(options.companyId ? { company_id: options.companyId } : {}),
    });
    // CallRail's collection key is `conversations`; accept `text_messages` too
    // defensively in case of API variation.
    const items = data.conversations ?? data.text_messages ?? [];
    all.push(...items);
    if (items.length < 250 || (data.total_pages && page >= data.total_pages)) break;
    page += 1;
  }
  return all;
}

/** Format YYYY-MM-DD in UTC. */
export function formatDateForApi(d: Date): string {
  return d.toISOString().slice(0, 10);
}
