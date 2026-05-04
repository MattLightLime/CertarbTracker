/**
 * GoTo "Participants" field labels mapped to lead_source slugs.
 *
 * GoTo records inbound calls with a Participants field that may contain
 * the labeled tracking number (e.g. "TM HURRICANE YARD SIGNS"). We use
 * those labels to attribute the call to a marketing channel.
 *
 * `null` means the label exists but is internal traffic — do NOT create
 * a lead for these.
 */
export const GOTO_LABEL_TO_SOURCE: Record<string, string | null> = {
  "TM MAP LISTING NASHVILLE": "google_my_business",
  "TM HURRICANE YARD SIGNS": "yard_signs",
  "TM 629-CUT-TREE": "website_main",
  "TCATS HQ": null,
};

export function gotoLabelToSourceSlug(participants: string | null | undefined): string | null {
  if (!participants) return null;
  const upper = participants.toUpperCase();
  for (const [label, slug] of Object.entries(GOTO_LABEL_TO_SOURCE)) {
    if (upper.includes(label.toUpperCase())) {
      return slug;
    }
  }
  return null;
}
