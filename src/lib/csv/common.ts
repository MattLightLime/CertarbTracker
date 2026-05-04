/**
 * Helpers shared across all Jobber CSV parsers.
 *
 * Jobber exports use:
 *   - "-" to represent NULL/empty in many cells
 *   - "$" prefix and comma thousands in money columns
 *   - "Mon DD, YYYY" date format (e.g. "Apr 21, 2026")
 *   - Header capitalisation that varies between exports
 */

export function nullish(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!s || s === "-") return null;
  return s;
}

export function parseMoney(v: unknown): number | null {
  const s = nullish(v);
  if (!s) return null;
  const cleaned = s.replace(/[$,]/g, "");
  const n = Number.parseFloat(cleaned);
  return Number.isFinite(n) ? n : null;
}

export function parseInteger(v: unknown): number | null {
  const s = nullish(v);
  if (!s) return null;
  const n = Number.parseInt(s.replace(/[^\d-]/g, ""), 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * Parses Jobber's "Mon DD, YYYY" or any string Date can handle.
 * Returns YYYY-MM-DD (date-only ISO) or null.
 */
export function parseJobberDate(v: unknown): string | null {
  const s = nullish(v);
  if (!s) return null;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Build a header lookup that is whitespace + case insensitive and tolerates
 * trailing punctuation like "($)" or "#".
 */
export function makeHeaderLookup(headers: string[]) {
  const norm = (h: string) =>
    h.toLowerCase().replace(/[\s_]+/g, " ").replace(/[()$#]/g, "").trim();
  const map = new Map<string, string>();
  for (const h of headers) map.set(norm(h), h);
  return (...candidates: string[]): string | null => {
    for (const c of candidates) {
      const found = map.get(norm(c));
      if (found) return found;
    }
    return null;
  };
}

export type RowAccessor = (row: Record<string, unknown>) => string | null;

export function pick(lookup: ReturnType<typeof makeHeaderLookup>, ...candidates: string[]): RowAccessor {
  const header = lookup(...candidates);
  return (row) => (header ? nullish(row[header]) : null);
}
