/**
 * Centralized date/time formatting tied to a configurable display timezone.
 *
 * Storage: every timestamp lives in the DB as UTC (Postgres timestamptz).
 * Display: formatted in the timezone set via NEXT_PUBLIC_DISPLAY_TIMEZONE
 *          (defaults to America/Chicago = Central, matching Nashville HQ).
 *
 * Set NEXT_PUBLIC_DISPLAY_TIMEZONE in Vercel env vars to override:
 *   - "America/Chicago"     Central (default)
 *   - "America/Denver"      Mountain
 *   - "America/New_York"    Eastern
 *   - "America/Los_Angeles" Pacific
 *
 * The "America/<city>" form is preferred over CST/MST/etc. because it
 * automatically respects DST shifts (e.g. CST → CDT in summer).
 */
const TZ = process.env.NEXT_PUBLIC_DISPLAY_TIMEZONE?.trim() || "America/Chicago";

const dateFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  year: "numeric",
  month: "numeric",
  day: "numeric",
});

const timeFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

const dateTimeFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

const tzAbbrFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  timeZoneName: "short",
});

/** "5/5/2026" */
export function formatDate(input: string | Date | number | null | undefined): string {
  if (!input) return "—";
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return "—";
  return dateFormatter.format(d);
}

/** "2:08 PM" */
export function formatTime(input: string | Date | number | null | undefined): string {
  if (!input) return "—";
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return "—";
  return timeFormatter.format(d);
}

/** "5/5/2026, 2:08 PM" */
export function formatDateTime(input: string | Date | number | null | undefined): string {
  if (!input) return "—";
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return "—";
  return dateTimeFormatter.format(d);
}

/**
 * "CST" / "CDT" / "MST" — current short-form abbreviation for the
 * configured timezone. Useful for column headers / footnotes.
 */
export function timezoneAbbreviation(at: Date = new Date()): string {
  // Intl tzname is the LAST part of the formatted string.
  const parts = tzAbbrFormatter.formatToParts(at);
  const tzPart = parts.find((p) => p.type === "timeZoneName");
  return tzPart?.value ?? TZ;
}

export const DISPLAY_TIMEZONE = TZ;
