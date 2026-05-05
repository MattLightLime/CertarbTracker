/**
 * Import-token auth check. Allows /api/import/* endpoints to be called
 * without a logged-in Supabase session — used by external triggers like
 * Zapier, Make, Postmark inbound, cron-job.org, etc.
 *
 * Token can be passed as:
 *   - `X-Import-Token: <value>` header
 *   - `?token=<value>` query param
 *
 * If IMPORT_TOKEN env var is unset, this returns false (closed by default).
 */
export function importTokenMatches(req: Request): boolean {
  const expected = process.env.IMPORT_TOKEN?.trim();
  if (!expected) return false;
  const header = req.headers.get("x-import-token");
  if (header && header.trim() === expected) return true;
  try {
    const url = new URL(req.url);
    const q = url.searchParams.get("token");
    if (q && q.trim() === expected) return true;
  } catch {
    /* swallow */
  }
  return false;
}
