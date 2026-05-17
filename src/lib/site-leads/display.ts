/**
 * Display helpers for site_leads — shared between the list page, detail page,
 * and the status-update client component so labels/colors stay in lockstep.
 * Values match what the bcma estimate widget writes (service_type is comma-
 * separated, lead_status is one of the five workflow stages).
 */

export const SITE_LEAD_STATUSES = [
  "request_submitted",
  "estimate_sent",
  "appointment_scheduled",
  "signed_estimate",
  "abandoned_request",
] as const;
export type SiteLeadStatus = (typeof SITE_LEAD_STATUSES)[number];

export const STATUS_LABELS: Record<string, string> = {
  abandoned_request: "Abandoned",
  request_submitted: "New",
  estimate_sent: "Estimate Sent",
  appointment_scheduled: "Scheduled",
  signed_estimate: "Signed",
};

/** Tailwind classes for the rounded-pill badge per status. */
export const STATUS_BADGE: Record<string, string> = {
  abandoned_request: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  request_submitted: "bg-blue-500/15 text-blue-700 dark:text-blue-300",
  estimate_sent: "bg-purple-500/15 text-purple-700 dark:text-purple-300",
  appointment_scheduled: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  signed_estimate: "bg-green-500/15 text-green-700 dark:text-green-300",
};

export function statusLabel(s: string | null | undefined): string {
  if (!s) return "—";
  return STATUS_LABELS[s] ?? s;
}

export function statusBadgeClass(s: string | null | undefined): string {
  const base = "rounded-full px-2 py-0.5 text-xs font-medium";
  if (!s) return `${base} bg-muted text-muted-foreground`;
  return `${base} ${STATUS_BADGE[s] ?? "bg-muted text-muted-foreground"}`;
}

const SERVICE_LABELS: Record<string, string> = {
  tree_removal: "Tree Removal",
  trimming_pruning: "Trimming / Pruning",
  tree_health: "Tree Health",
  stump_grinding: "Stump Grinding",
  emergency: "Emergency",
  other: "Other",
};

/** Bcma stores service_type as a comma-separated multi-select. */
export function formatServiceType(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => SERVICE_LABELS[s] ?? s);
}

/** "contact_info" → "Contact info". */
export function formatAbandonStep(step: string | null | undefined): string {
  if (!step) return "—";
  const cleaned = step.replace(/_/g, " ");
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}
