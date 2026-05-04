import { normalizePhone } from "@/lib/utils/phone";
import { makeHeaderLookup, nullish, pick } from "./common";

/**
 * GoTo Call Reports CSV parser, tuned to the actual export format
 * (verified against a user's real download):
 *
 *   Date                       — ISO 8601 UTC, e.g. 2026-04-05T15:28:31.032Z
 *   Date [US/Mountain]         — same in local TZ
 *   Answer time                — ISO 8601 UTC, blank if missed
 *   Answer time [US/Mountain]
 *   Duration [Milliseconds]    — integer ms, authoritative
 *   Duration                   — pretty form like "25s" / "1m 19s"
 *   End time                   — ISO 8601 UTC
 *   End time [US/Mountain]
 *   Direction                  — "Inbound" | "Outbound"
 *   Call Result                — "Dial plan call ended" | "Missed Call" | "Answered" | etc
 *   From                       — JUST a phone, e.g. "+14062701374"
 *   Participants               — semicolon-separated "+phone: label" pairs
 *                                e.g. "+14066301630: CATSDir - Billings MT +14066301630;+14062701374"
 *   Recordings, Voicemails     — "true" | "false"
 *   Conversation space id      — UUID, perfect idempotent key
 *   Disposition, Tags
 *   Call Provider              — e.g. "PSTN"
 */

export interface ParsedGotoCsvRow {
  external_id: string;
  call_date: string;
  duration_sec: number | null;
  direction: "inbound" | "outbound";
  caller_phone_raw: string | null;
  caller_phone_normalized: string | null;
  caller_name: string | null;
  participants_raw: string | null;
  participant_phones: string[];
  tracking_number_norm: string | null;
  tracking_label: string | null;
  call_result: string | null;
  was_answered: boolean;
  has_recording: boolean;
  has_voicemail: boolean;
  call_provider: string | null;
  disposition: string | null;
  tags: string | null;
}

export function parseGotoCsv(rows: Record<string, unknown>[]): {
  parsed: ParsedGotoCsvRow[];
  skipped: { row: number; reason: string }[];
} {
  if (rows.length === 0) return { parsed: [], skipped: [] };
  const headers = Object.keys(rows[0]);
  const lookup = makeHeaderLookup(headers);

  // Note: header lookup strips parens / [] / # — so "Date [US/Mountain]"
  // matches "Date US/Mountain" after normalization. Order our candidates so
  // the UTC ISO column wins over the local-time variant.
  const dateAcc = pick(lookup, "Date", "Call date");
  const answerTimeAcc = pick(lookup, "Answer time");
  const durationMsAcc = pick(lookup, "Duration Milliseconds", "Duration ms");
  const durationPrettyAcc = pick(lookup, "Duration");
  const directionAcc = pick(lookup, "Direction");
  const fromAcc = pick(lookup, "From");
  const participantsAcc = pick(lookup, "Participants");
  const resultAcc = pick(lookup, "Call Result", "Result");
  const idAcc = pick(
    lookup,
    "Conversation space id",
    "Conversation id",
    "Call ID",
    "Id",
  );
  const recordingsAcc = pick(lookup, "Recordings");
  const voicemailsAcc = pick(lookup, "Voicemails");
  const dispositionAcc = pick(lookup, "Disposition");
  const tagsAcc = pick(lookup, "Tags");
  const providerAcc = pick(lookup, "Call Provider", "Provider");

  const parsed: ParsedGotoCsvRow[] = [];
  const skipped: { row: number; reason: string }[] = [];

  rows.forEach((row, idx) => {
    const dateStr = nullish(dateAcc(row));
    if (!dateStr) {
      skipped.push({ row: idx + 2, reason: "missing Date" });
      return;
    }
    const callDate = parseIsoOrNull(dateStr);
    if (!callDate) {
      skipped.push({ row: idx + 2, reason: `unparseable date: ${dateStr}` });
      return;
    }

    const explicitId = nullish(idAcc(row));
    if (!explicitId) {
      // Without a Conversation space id we can't dedupe reliably; skip.
      skipped.push({ row: idx + 2, reason: "missing Conversation space id" });
      return;
    }

    const dirRaw = (directionAcc(row) ?? "").toLowerCase();
    const direction: "inbound" | "outbound" = dirRaw.includes("out")
      ? "outbound"
      : "inbound";

    // Customer phone: From column. Always raw E.164-ish; normalize.
    const fromCell = nullish(fromAcc(row));
    const callerPhoneNormalized = normalizePhone(fromCell);

    // Parse Participants — semicolons separate entries.
    const partsCell = nullish(participantsAcc(row));
    const partsParsed = parseParticipants(partsCell, callerPhoneNormalized);

    // Caller name: look up in participants for the entry matching From.
    let callerName: string | null = null;
    if (callerPhoneNormalized) {
      const entry = partsParsed.entries.find(
        (e) => e.phoneNormalized === callerPhoneNormalized && e.label,
      );
      // The label is often the phone again (no CNAM), so only use if it differs.
      if (
        entry?.label &&
        normalizePhone(entry.label) !== callerPhoneNormalized
      ) {
        callerName = entry.label;
      }
    }

    // Duration: prefer milliseconds column for accuracy.
    let durationSec: number | null = null;
    const ms = nullish(durationMsAcc(row));
    if (ms) {
      const n = Number.parseInt(ms, 10);
      if (Number.isFinite(n)) durationSec = Math.round(n / 1000);
    }
    if (durationSec === null) durationSec = parsePrettyDuration(durationPrettyAcc(row));

    const callResult = nullish(resultAcc(row));
    const wasAnswered = (() => {
      if (callResult) {
        const r = callResult.toLowerCase();
        if (r.includes("answer")) return true;
        if (r.includes("missed")) return false;
        if (r.includes("voicemail")) return false;
      }
      // Heuristic: any answer time present, or duration > 0
      if (nullish(answerTimeAcc(row))) return true;
      return (durationSec ?? 0) > 0;
    })();

    parsed.push({
      external_id: explicitId,
      call_date: callDate,
      duration_sec: durationSec,
      direction,
      caller_phone_raw: fromCell,
      caller_phone_normalized: callerPhoneNormalized,
      caller_name: callerName,
      participants_raw: partsCell,
      participant_phones: partsParsed.phones,
      tracking_number_norm: partsParsed.trackingPhone,
      tracking_label: partsParsed.trackingLabel,
      call_result: callResult,
      was_answered: wasAnswered,
      has_recording: parseBoolish(recordingsAcc(row)),
      has_voicemail: parseBoolish(voicemailsAcc(row)),
      call_provider: nullish(providerAcc(row)),
      disposition: nullish(dispositionAcc(row)),
      tags: nullish(tagsAcc(row)),
    });
  });

  return { parsed, skipped };
}

interface ParticipantEntry {
  phoneRaw: string;
  phoneNormalized: string | null;
  label: string | null;
}

interface ParticipantsParsed {
  entries: ParticipantEntry[];
  phones: string[];
  trackingPhone: string | null;
  trackingLabel: string | null;
}

/**
 * Parse "+14066301630: CATSDir - Billings MT +14066301630;+14062701374" into
 * structured entries. The "tracking" candidate is the first non-customer
 * participant that has a meaningful (non-phone) label.
 */
function parseParticipants(
  cell: string | null,
  customerPhoneNormalized: string | null,
): ParticipantsParsed {
  if (!cell) {
    return { entries: [], phones: [], trackingPhone: null, trackingLabel: null };
  }
  const parts = cell.split(/\s*;\s*/).filter(Boolean);
  const entries: ParticipantEntry[] = [];
  for (const p of parts) {
    const colonIdx = p.indexOf(":");
    let phoneRaw: string;
    let label: string | null = null;
    if (colonIdx >= 0) {
      phoneRaw = p.slice(0, colonIdx).trim();
      label = p.slice(colonIdx + 1).trim() || null;
    } else {
      phoneRaw = p.trim();
    }
    entries.push({
      phoneRaw,
      phoneNormalized: normalizePhone(phoneRaw),
      label,
    });
  }
  const phones = entries
    .map((e) => e.phoneNormalized)
    .filter((p): p is string => !!p);

  // Tracking candidate: first participant that ISN'T the customer AND has a
  // label that isn't just the phone repeated.
  let trackingPhone: string | null = null;
  let trackingLabel: string | null = null;
  for (const e of entries) {
    if (!e.phoneNormalized) continue;
    if (
      customerPhoneNormalized &&
      e.phoneNormalized === customerPhoneNormalized
    ) {
      continue;
    }
    trackingPhone = e.phoneNormalized;
    if (e.label && normalizePhone(e.label) !== e.phoneNormalized) {
      trackingLabel = e.label;
    }
    break;
  }
  // Fallback: if nobody has a non-phone label, just take the first non-customer.
  if (!trackingPhone) {
    const fallback = entries.find(
      (e) =>
        e.phoneNormalized &&
        e.phoneNormalized !== customerPhoneNormalized,
    );
    if (fallback?.phoneNormalized) {
      trackingPhone = fallback.phoneNormalized;
      trackingLabel = fallback.label;
    }
  }

  return { entries, phones, trackingPhone, trackingLabel };
}

function parseIsoOrNull(s: string): string | null {
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function parsePrettyDuration(cell: string | null | undefined): number | null {
  if (!cell) return null;
  const s = cell.trim();
  if (!s) return null;
  let total = 0;
  let matched = false;
  const hMatch = s.match(/(\d+)\s*h/i);
  const mMatch = s.match(/(\d+)\s*m(?!s)/i);
  const sMatch = s.match(/(\d+)\s*s/i);
  if (hMatch) {
    total += Number.parseInt(hMatch[1], 10) * 3600;
    matched = true;
  }
  if (mMatch) {
    total += Number.parseInt(mMatch[1], 10) * 60;
    matched = true;
  }
  if (sMatch) {
    total += Number.parseInt(sMatch[1], 10);
    matched = true;
  }
  if (matched) return total;
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) ? n : null;
}

function parseBoolish(v: string | null | undefined): boolean {
  if (!v) return false;
  return /^(true|yes|1|y)$/i.test(v.trim());
}
