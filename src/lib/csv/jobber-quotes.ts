import { normalizePhone } from "@/lib/utils/phone";
import {
  makeHeaderLookup,
  parseInteger,
  parseJobberDate,
  parseMoney,
  pick,
} from "./common";

export interface ParsedQuoteRow {
  quote_number: number;
  job_numbers: string | null;
  client_name: string | null;
  client_email: string | null;
  client_phone_raw: string | null;
  client_phone_normalized: string | null;
  service_street: string | null;
  service_city: string | null;
  service_province: string | null;
  service_zip: string | null;
  title: string | null;
  line_items: string | null;
  status: string;
  lead_source_raw: string | null;
  salesperson: string | null;
  subtotal: number | null;
  total: number | null;
  discount: number | null;
  required_deposit: number | null;
  collected_deposit: number | null;
  drafted_date: string | null;
  sent_date: string | null;
  approved_date: string | null;
  converted_date: string | null;
  archived_date: string | null;
}

export function parseJobberQuotes(rows: Record<string, unknown>[]): {
  parsed: ParsedQuoteRow[];
  skipped: { row: number; reason: string }[];
} {
  if (rows.length === 0) return { parsed: [], skipped: [] };
  const headers = Object.keys(rows[0]);
  const lookup = makeHeaderLookup(headers);

  const num = pick(lookup, "Quote #", "Quote Number", "Quote No");
  const jobNumbers = pick(lookup, "Job #s", "Job Numbers");
  const clientName = pick(lookup, "Client name", "Client", "Customer");
  const clientEmail = pick(lookup, "Client email", "Email");
  const clientPhone = pick(lookup, "Client phone", "Phone", "Sent to");
  const street = pick(lookup, "Service street", "Property Street");
  const city = pick(lookup, "Service city");
  const province = pick(lookup, "Service province", "Service state", "State");
  const zip = pick(lookup, "Service ZIP", "Service zip", "Postal Code");
  const salesperson = pick(lookup, "Salesperson");
  const title = pick(lookup, "Title");
  const status = pick(lookup, "Status");
  const leadSource = pick(lookup, "Lead source");
  const lineItems = pick(lookup, "Line items");
  const subtotal = pick(lookup, "Subtotal", "Subtotal ($)");
  const total = pick(lookup, "Total", "Total ($)");
  const discount = pick(lookup, "Discount", "Discount ($)");
  const reqDeposit = pick(lookup, "Required deposit", "Required deposit ($)");
  const colDeposit = pick(lookup, "Collected deposit", "Collected deposit ($)");
  const draftedDate = pick(lookup, "Drafted date");
  const sentDate = pick(lookup, "Sent date");
  const approvedDate = pick(lookup, "Approved date");
  const convertedDate = pick(lookup, "Converted date");
  const archivedDate = pick(lookup, "Archived date");

  const parsed: ParsedQuoteRow[] = [];
  const skipped: { row: number; reason: string }[] = [];

  rows.forEach((row, idx) => {
    const quoteNum = parseInteger(num(row));
    if (!quoteNum) {
      skipped.push({ row: idx + 2, reason: "missing quote number" });
      return;
    }
    const phoneRaw = clientPhone(row);
    parsed.push({
      quote_number: quoteNum,
      job_numbers: jobNumbers(row),
      client_name: clientName(row),
      client_email: clientEmail(row),
      client_phone_raw: phoneRaw,
      client_phone_normalized: normalizePhone(phoneRaw),
      service_street: street(row),
      service_city: city(row),
      service_province: province(row),
      service_zip: zip(row),
      title: title(row),
      line_items: lineItems(row),
      status: status(row) ?? "Awaiting response",
      lead_source_raw: leadSource(row),
      salesperson: salesperson(row),
      subtotal: parseMoney(subtotal(row)),
      total: parseMoney(total(row)),
      discount: parseMoney(discount(row)),
      required_deposit: parseMoney(reqDeposit(row)),
      collected_deposit: parseMoney(colDeposit(row)),
      drafted_date: parseJobberDate(draftedDate(row)),
      sent_date: parseJobberDate(sentDate(row)),
      approved_date: parseJobberDate(approvedDate(row)),
      converted_date: parseJobberDate(convertedDate(row)),
      archived_date: parseJobberDate(archivedDate(row)),
    });
  });

  return { parsed, skipped };
}
