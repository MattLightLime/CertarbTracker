import { jobberRawSourceToSlug } from "@/lib/utils/jobber-source-map";

/**
 * Shared attribution-source resolver used by both the Jobber Attribution page
 * and the Marketing Spend (spend-vs-revenue) chart. Keeping them on the same
 * resolver means a quote attributed to "HomePros Magazine" in one place is
 * attributed to it everywhere — and the alias collapsing (HomePros == Money
 * Savers) holds across the app.
 */

/** Confidence we assign to a quote attributed off Jobber's tag (display-only). */
export const JOBBER_TAG_CONFIDENCE = 0.55;

export type SourceKind = "match" | "tag" | "none";

/**
 * Display-level merges: sources that are the same business but appear under
 * multiple names (in our lead_sources table OR as Jobber tags) get unified
 * to a single canonical label so chart bars collapse.
 */
export const SOURCE_ALIASES: Array<{ match: RegExp; canonical: string }> = [
  // HomePros Magazine == Money Savers — same business, two names.
  { match: /money\s*saver|home\s*pros/i, canonical: "HomePros Magazine" },
  // Roll up every Google channel (Ads, LSA, My Business, …) into one bucket.
  // Matched against display_names and Jobber-tag passthroughs alike.
  { match: /^google\b/i, canonical: "Google" },
];

export function canonicalizeSourceName(name: string): string {
  for (const a of SOURCE_ALIASES) {
    if (a.match.test(name)) return a.canonical;
  }
  return name;
}

/**
 * Resolve a quote's attribution source for display.
 *   1. A real lead-quote match wins.
 *   2. Else fall back to Jobber's own lead_source tag.
 *      - "referral" → "Referrals" bucket
 *      - any recognized channel slug → that source's display_name
 *   3. Last-ditch: the raw tag itself canonicalized (catches aliased names
 *      that don't have a slug mapping, e.g. "Money Savers").
 *   4. Everything else → "Other".
 */
export function resolveSource(
  leadSourceRaw: string | null | undefined,
  matchedSourceName: string | null | undefined,
  slugToDisplay: Map<string, string>,
): { name: string; kind: SourceKind } {
  if (matchedSourceName) {
    return { name: canonicalizeSourceName(matchedSourceName), kind: "match" };
  }
  const slug = jobberRawSourceToSlug(leadSourceRaw);
  if (slug === "referral") return { name: "Referrals", kind: "tag" };
  if (slug && slugToDisplay.has(slug)) {
    return { name: canonicalizeSourceName(slugToDisplay.get(slug) ?? "Other"), kind: "tag" };
  }
  if (leadSourceRaw) {
    const aliased = canonicalizeSourceName(leadSourceRaw);
    if (aliased !== leadSourceRaw) return { name: aliased, kind: "tag" };
  }
  return { name: "Other", kind: "none" };
}
