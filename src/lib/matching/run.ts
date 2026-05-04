import type { SupabaseClient } from "@supabase/supabase-js";
import { jobberRawSourceToSlug } from "@/lib/utils/jobber-source-map";

/**
 * Attribution matching engine.
 *
 * For every jobber_quote that doesn't yet have a `lead_quote_matches` row,
 * search the leads table for a likely match using:
 *
 *   1. Phone-exact within ±90 days of drafted_date (confidence 0.90-0.95)
 *   2. Name-exact (lower(first+last)) within ±60 days  (0.70-0.80)
 *   3. (Optional) email match — bumps confidence + 0.10
 *   4. Date-proximity bonus
 *
 * Decision thresholds:
 *   ≥ 0.80 → auto-match → lead_quote_matches (status='auto')
 *   0.50–0.79 → manual_review_queue (low_confidence_match)
 *   < 0.50 / no match → manual_review_queue (no_matching_lead)
 *
 * If Jobber's own `lead_source_raw` carries a recognizable source name and
 * we still have no lead, we drop a review item with a `suggested_source_id`
 * so a human can click-confirm.
 */
export interface RunMatchingResult {
  considered: number;
  auto_matches: number;
  review_low_confidence: number;
  review_no_match: number;
  errors: number;
}

export async function runMatching(
  supabase: SupabaseClient,
  options: { batchLimit?: number } = {},
): Promise<RunMatchingResult> {
  const limit = options.batchLimit ?? 1000;

  // Skip quotes that already have an active (non-rejected) match.
  const { data: matched } = await supabase
    .from("lead_quote_matches")
    .select("jobber_quote_id, status");
  const matchedIds = new Set(
    (matched ?? [])
      .filter((m) => m.status !== "rejected")
      .map((m) => m.jobber_quote_id),
  );

  // Quotes already in the pending review queue are RE-tried — new leads may
  // have arrived since the last run that change the outcome.
  const { data: pendingQueue } = await supabase
    .from("manual_review_queue")
    .select("id, jobber_quote_id")
    .eq("status", "pending");
  const pendingReviewByQuote = new Map(
    (pendingQueue ?? []).map((r) => [r.jobber_quote_id as string, r.id as string]),
  );

  const { data: quotes, error } = await supabase
    .from("jobber_quotes")
    .select(
      "id, quote_number, client_name, client_phone_normalized, client_email, lead_source_raw, drafted_date, sent_date",
    )
    .order("drafted_date", { ascending: false, nullsFirst: false })
    .limit(limit);
  if (error) throw new Error(`fetch quotes: ${error.message}`);

  const { data: sources } = await supabase.from("lead_sources").select("id, slug");
  const sourceBySlug = new Map((sources ?? []).map((s) => [s.slug, s.id as string]));

  const result: RunMatchingResult = {
    considered: 0,
    auto_matches: 0,
    review_low_confidence: 0,
    review_no_match: 0,
    errors: 0,
  };

  for (const q of quotes ?? []) {
    if (matchedIds.has(q.id)) continue; // already matched — leave it
    result.considered += 1;

    const existingReviewId = pendingReviewByQuote.get(q.id);
    const anchor = q.drafted_date ?? q.sent_date ?? null;
    const candidates = await findCandidates(supabase, q, anchor);

    if (candidates.length === 0) {
      // No candidates — leave existing review row in place if any, otherwise create one.
      if (existingReviewId) continue;
      const suggestedSlug = jobberRawSourceToSlug(q.lead_source_raw);
      const suggestedSourceId = suggestedSlug ? sourceBySlug.get(suggestedSlug) ?? null : null;
      const { error } = await supabase.from("manual_review_queue").insert({
        jobber_quote_id: q.id,
        reason: "no_matching_lead",
        suggested_source_id: suggestedSourceId,
        candidate_leads: [],
      });
      if (error) result.errors += 1;
      else result.review_no_match += 1;
      continue;
    }

    const best = candidates[0];

    if (best.confidence >= 0.8) {
      const { error } = await supabase.from("lead_quote_matches").insert({
        lead_id: best.lead_id,
        jobber_quote_id: q.id,
        match_method: best.method,
        match_confidence: best.confidence,
        phone_match: best.phone_match,
        name_match: best.name_match,
        date_proximity_days: best.date_proximity_days,
        status: "auto",
      });
      if (error) {
        result.errors += 1;
      } else {
        result.auto_matches += 1;
        // If this quote was sitting in review, mark it resolved.
        if (existingReviewId) {
          await supabase
            .from("manual_review_queue")
            .update({
              status: "resolved",
              resolution: "auto_rematch",
              resolved_lead_id: best.lead_id,
              resolved_at: new Date().toISOString(),
            })
            .eq("id", existingReviewId);
        }
      }
    } else {
      const reason = best.confidence >= 0.5 ? "low_confidence_match" : "no_matching_lead";
      const candidatePayload = candidates.slice(0, 5).map((c) => ({
        lead_id: c.lead_id,
        confidence: c.confidence,
        method: c.method,
      }));
      if (existingReviewId) {
        // Update the existing row with the latest suggestions instead of inserting a duplicate.
        const { error } = await supabase
          .from("manual_review_queue")
          .update({
            reason,
            suggested_lead_id: best.lead_id,
            candidate_leads: candidatePayload,
            updated_at: new Date().toISOString(),
          })
          .eq("id", existingReviewId);
        if (error) result.errors += 1;
        else if (reason === "low_confidence_match") result.review_low_confidence += 1;
        else result.review_no_match += 1;
      } else {
        const { error } = await supabase.from("manual_review_queue").insert({
          jobber_quote_id: q.id,
          reason,
          suggested_lead_id: best.lead_id,
          candidate_leads: candidatePayload,
        });
        if (error) result.errors += 1;
        else if (reason === "low_confidence_match") result.review_low_confidence += 1;
        else result.review_no_match += 1;
      }
    }
  }

  return result;
}

interface Candidate {
  lead_id: string;
  confidence: number;
  method: "phone_exact" | "name_exact" | "name_fuzzy";
  phone_match: boolean;
  name_match: boolean;
  date_proximity_days: number | null;
}

interface QuoteSlim {
  id: string;
  quote_number: number;
  client_name: string | null;
  client_phone_normalized: string | null;
  client_email: string | null;
  drafted_date: string | null;
  sent_date: string | null;
}

async function findCandidates(
  supabase: SupabaseClient,
  q: QuoteSlim,
  anchor: string | null,
): Promise<Candidate[]> {
  const candidates: Candidate[] = [];

  // 1. Phone exact within ±90 days.
  if (q.client_phone_normalized) {
    const { data } = await supabase
      .from("leads")
      .select("id, lead_date, first_name, last_name, email")
      .eq("phone_normalized", q.client_phone_normalized)
      .order("lead_date", { ascending: false })
      .limit(20);
    for (const l of data ?? []) {
      const proximity = anchor ? daysBetween(anchor, l.lead_date) : null;
      if (proximity !== null && Math.abs(proximity) > 90) continue;
      let confidence = 0.9;
      if (proximity !== null && Math.abs(proximity) <= 3) confidence += 0.05;
      else if (proximity !== null && Math.abs(proximity) > 30) confidence -= 0.1;
      if (q.client_email && l.email && q.client_email.toLowerCase() === l.email.toLowerCase()) {
        confidence += 0.1;
      }
      const nameOk =
        nameMatches(q.client_name, [l.first_name, l.last_name].filter(Boolean).join(" "));
      candidates.push({
        lead_id: l.id,
        confidence: Math.min(0.99, confidence),
        method: "phone_exact",
        phone_match: true,
        name_match: nameOk,
        date_proximity_days: proximity,
      });
    }
  }

  // 2. Name exact within ±60 days (only if we don't already have a strong phone hit).
  if (q.client_name && (candidates.length === 0 || candidates[0].confidence < 0.9)) {
    const parts = splitName(q.client_name);
    if (parts) {
      const { data } = await supabase
        .from("leads")
        .select("id, lead_date, first_name, last_name, email")
        .ilike("first_name", parts.first)
        .ilike("last_name", parts.last)
        .order("lead_date", { ascending: false })
        .limit(20);
      for (const l of data ?? []) {
        const proximity = anchor ? daysBetween(anchor, l.lead_date) : null;
        if (proximity !== null && Math.abs(proximity) > 60) continue;
        let confidence = 0.75;
        if (proximity !== null && Math.abs(proximity) <= 3) confidence += 0.05;
        else if (proximity !== null && Math.abs(proximity) > 30) confidence -= 0.1;
        if (q.client_email && l.email && q.client_email.toLowerCase() === l.email.toLowerCase()) {
          confidence += 0.1;
        }
        candidates.push({
          lead_id: l.id,
          confidence: Math.min(0.95, confidence),
          method: "name_exact",
          phone_match: false,
          name_match: true,
          date_proximity_days: proximity,
        });
      }
    }
  }

  // De-dupe by lead_id, keep highest confidence per lead.
  const byLead = new Map<string, Candidate>();
  for (const c of candidates) {
    const cur = byLead.get(c.lead_id);
    if (!cur || c.confidence > cur.confidence) byLead.set(c.lead_id, c);
  }
  return [...byLead.values()].sort((a, b) => b.confidence - a.confidence);
}

function daysBetween(a: string, b: string): number {
  const ms = new Date(a).getTime() - new Date(b).getTime();
  return Math.round(ms / 86_400_000);
}

function nameMatches(qName: string | null, lName: string): boolean {
  if (!qName || !lName) return false;
  return qName.trim().toLowerCase() === lName.trim().toLowerCase();
}

function splitName(full: string): { first: string; last: string } | null {
  const parts = full.trim().split(/\s+/);
  if (parts.length < 2) return null;
  return { first: parts[0], last: parts.slice(1).join(" ") };
}
