// Excluded phones live in the public.excluded_phones table — managed via
// Supabase, no code change to add or remove a number. Dashboard pages call
// loadExcludedPhones() at request time and apply the resulting PostgREST
// filter to their queries. Sync paths use the upsert_lead_by_phone() RPC,
// which checks the same table server-side and skips lead creation when the
// phone matches.
import type { SupabaseClient } from "@supabase/supabase-js";

export async function loadExcludedPhones(supabase: SupabaseClient): Promise<string[]> {
  const { data } = await supabase
    .from("excluded_phones")
    .select("phone_normalized");
  return (data ?? [])
    .map((r) => r.phone_normalized as string | null)
    .filter((p): p is string => !!p);
}

// PostgREST `in` clause; returns null when the list is empty so callers can
// skip applying the filter (an empty `()` is rejected by PostgREST).
export function excludedPhonesFilter(phones: string[]): string | null {
  if (phones.length === 0) return null;
  return `(${phones.join(",")})`;
}
