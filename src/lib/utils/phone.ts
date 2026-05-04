/**
 * Strip a phone number to a 10-digit normalized form. Used as the primary
 * matching key across leads / quotes / call_records. EVERY ingestion path
 * must call this — divergence here breaks attribution silently.
 */
export function normalizePhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "");
  let normalized = digits;
  if (normalized.length === 11 && normalized.startsWith("1")) {
    normalized = normalized.slice(1);
  }
  return normalized.length === 10 ? normalized : null;
}

export function formatPhone(normalized: string | null | undefined): string {
  if (!normalized || normalized.length !== 10) return normalized ?? "";
  return `(${normalized.slice(0, 3)}) ${normalized.slice(3, 6)}-${normalized.slice(6)}`;
}
