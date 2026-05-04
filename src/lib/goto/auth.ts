/**
 * GoTo (formerly Jive) OAuth token refresh.
 *
 * GoTo uses OAuth 2.0 with a long-lived refresh token. We exchange it for a
 * short-lived access token (TTL ~3600s) on every cron tick. The refresh
 * token itself rotates on use — every successful refresh returns a NEW
 * refresh_token that must be persisted, otherwise the next refresh fails.
 *
 * Because Vercel serverless functions can't write back to environment
 * variables, we persist the rotated refresh_token in the data_sync_log
 * table (sync_type='goto_oauth', source_table='_oauth') and read whichever
 * value is newer between the env var and the DB.
 *
 * Setup (one-time):
 *   1. Create an OAuth client at https://developer.goto.com/Console/
 *   2. Set redirect URI to e.g. http://localhost:3000/oauth/callback
 *   3. In a browser, visit:
 *        https://authentication.logmeininc.com/oauth/authorize
 *          ?client_id=<id>&response_type=code&redirect_uri=<uri>
 *      and approve. The browser is redirected to the callback URL with
 *      ?code=<auth_code>.
 *   4. Exchange the code for tokens:
 *        curl -u <id>:<secret> \
 *          -d "grant_type=authorization_code&code=<auth_code>&redirect_uri=<uri>" \
 *          https://authentication.logmeininc.com/oauth/token
 *   5. Save `refresh_token` to GOTO_REFRESH_TOKEN.
 *   6. Save `principal` / account info to GOTO_ACCOUNT_KEY.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

const TOKEN_URL = "https://authentication.logmeininc.com/oauth/token";

export interface GotoTokens {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  account_key?: string;
}

/**
 * Get a fresh access token. Reads the latest refresh_token from data_sync_log
 * (falls back to env), exchanges it, and persists the rotated refresh_token
 * back to data_sync_log.
 */
export async function getGotoAccessToken(supabase: SupabaseClient): Promise<GotoTokens> {
  const clientId = process.env.GOTO_CLIENT_ID;
  const clientSecret = process.env.GOTO_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error("GOTO_CLIENT_ID / GOTO_CLIENT_SECRET not set");
  }

  const refreshToken = await getCurrentRefreshToken(supabase);
  if (!refreshToken) {
    throw new Error(
      "No GoTo refresh token available. Set GOTO_REFRESH_TOKEN in env after the one-time OAuth dance.",
    );
  }

  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`GoTo token refresh failed (${res.status}): ${text.slice(0, 500)}`);
  }

  const data = JSON.parse(text) as {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
    principal?: string;
  };

  // Persist rotated refresh token if present and different.
  if (data.refresh_token && data.refresh_token !== refreshToken) {
    await persistRefreshToken(supabase, data.refresh_token);
  }

  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_in: data.expires_in,
    account_key: process.env.GOTO_ACCOUNT_KEY ?? data.principal,
  };
}

async function getCurrentRefreshToken(supabase: SupabaseClient): Promise<string | null> {
  const { data } = await supabase
    .from("data_sync_log")
    .select("error_details")
    .eq("sync_type", "goto_oauth")
    .eq("status", "completed")
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const stored = (data?.error_details as { refresh_token?: string } | null)?.refresh_token;
  return stored ?? process.env.GOTO_REFRESH_TOKEN ?? null;
}

async function persistRefreshToken(supabase: SupabaseClient, token: string): Promise<void> {
  await supabase.from("data_sync_log").insert({
    sync_type: "goto_oauth",
    source_table: "_oauth",
    status: "completed",
    error_details: { refresh_token: token, rotated_at: new Date().toISOString() },
    completed_at: new Date().toISOString(),
  });
}
