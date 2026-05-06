// 10-digit normalized phones suppressed from inbound dashboards. Currently
// ALBERT's two tracking numbers — calls in either direction (caller side or
// tracking-number side) and any leads with these phones get hidden so they
// don't pollute /dashboard/calls, /dashboard/review, /dashboard/leads.
export const EXCLUDED_PHONES = ["9377663911", "4048733636"];

// Pre-formatted PostgREST `in` clause. Use with `.not(col, "in", EXCLUDED_PHONES_FILTER)`.
export const EXCLUDED_PHONES_FILTER = `(${EXCLUDED_PHONES.join(",")})`;
