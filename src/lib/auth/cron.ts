/**
 * Vercel Cron-style guard. Vercel sends `Authorization: Bearer <CRON_SECRET>`
 * to scheduled routes. We accept that OR a manual `?secret=` query for
 * external cron services / hand-running during development.
 */
export function cronAuthorized(req: Request): boolean {
  const expected = process.env.CRON_SECRET;
  if (!expected) return true; // not configured — allow during local dev
  const auth = req.headers.get("authorization");
  if (auth === `Bearer ${expected}`) return true;
  const url = new URL(req.url);
  if (url.searchParams.get("secret") === expected) return true;
  return false;
}
