/**
 * Best-effort detection of Jobber CSV file type by header columns.
 * Distinguishes quotes / jobs / invoices.
 */
export type JobberCsvKind = "quotes" | "jobs" | "invoices";

export function detectJobberCsv(headers: string[]): JobberCsvKind | null {
  const lower = headers.map((h) => h.toLowerCase());
  const has = (s: string) => lower.some((h) => h.includes(s));

  if (has("invoice #") || has("invoice number")) return "invoices";
  if (has("quote #") || has("quote number")) {
    // A quote export always has Drafted/Sent/Approved/Converted dates
    if (has("converted date") || has("drafted date") || has("approved date")) {
      return "quotes";
    }
  }
  if (has("job #") || has("job number")) return "jobs";
  return null;
}
