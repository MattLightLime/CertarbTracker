/**
 * Jobber's native lead_source field is unreliable (58% blank), but when
 * populated it carries a coarse hint we can map to our channels for the
 * manual review queue's `suggested_source_id`.
 */
const RULES: Array<{ match: RegExp; slug: string }> = [
  { match: /home\s*concepts/i, slug: "homeconcepts_magazine" },
  // HomePros also goes by "Music City" and "Money Savers" — same business.
  { match: /music\s*city|home\s*pros|money\s*saver/i, slug: "homepros_magazine" },
  { match: /google|adwords/i, slug: "google_ads" },
  { match: /facebook|meta/i, slug: "facebook_ads" },
  { match: /lsa|local\s*services/i, slug: "google_lsa" },
  { match: /referr/i, slug: "referral" },
  { match: /yard\s*sign/i, slug: "yard_signs" },
  { match: /website|web\s*form/i, slug: "website_main" },
  { match: /gmb|my\s*business|map/i, slug: "google_my_business" },
];

export function jobberRawSourceToSlug(raw: string | null | undefined): string | null {
  if (!raw) return null;
  for (const r of RULES) {
    if (r.match.test(raw)) return r.slug;
  }
  return null;
}
