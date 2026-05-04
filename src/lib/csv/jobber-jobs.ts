import { normalizePhone } from "@/lib/utils/phone";
import {
  makeHeaderLookup,
  parseInteger,
  parseJobberDate,
  parseMoney,
  pick,
} from "./common";

export interface ParsedJobRow {
  job_number: number;
  quote_number: number | null;
  invoice_numbers: string | null;
  client_name: string | null;
  client_email: string | null;
  client_phone_raw: string | null;
  client_phone_normalized: string | null;
  lead_source_raw: string | null;
  service_street: string | null;
  service_city: string | null;
  service_province: string | null;
  service_zip: string | null;
  title: string | null;
  line_items: string | null;
  salesperson: string | null;
  total_revenue: number | null;
  created_date: string | null;
  scheduled_start: string | null;
  closed_date: string | null;
}

export function parseJobberJobs(rows: Record<string, unknown>[]): {
  parsed: ParsedJobRow[];
  skipped: { row: number; reason: string }[];
} {
  if (rows.length === 0) return { parsed: [], skipped: [] };
  const headers = Object.keys(rows[0]);
  const lookup = makeHeaderLookup(headers);

  const num = pick(lookup, "Job #", "Job Number", "Job No");
  const quoteNumber = pick(lookup, "Quote #", "Quote Number");
  const invoiceNumbers = pick(lookup, "Invoice #s", "Invoice Numbers");
  const clientName = pick(lookup, "Client name", "Client");
  const clientEmail = pick(lookup, "Client email", "Email");
  const clientPhone = pick(lookup, "Client phone", "Phone");
  const leadSource = pick(lookup, "Lead source");
  const street = pick(lookup, "Service street", "Property Street");
  const city = pick(lookup, "Service city");
  const province = pick(lookup, "Service province", "State");
  const zip = pick(lookup, "Service ZIP", "Service zip");
  const title = pick(lookup, "Title");
  const lineItems = pick(lookup, "Line items");
  const salesperson = pick(lookup, "Salesperson");
  const total = pick(lookup, "Total", "Total ($)", "Total revenue");
  const createdDate = pick(lookup, "Created date", "Drafted date");
  const scheduledStart = pick(lookup, "Scheduled start", "Start date");
  const closedDate = pick(lookup, "Closed date", "Completion date");

  const parsed: ParsedJobRow[] = [];
  const skipped: { row: number; reason: string }[] = [];

  rows.forEach((row, idx) => {
    const jobNum = parseInteger(num(row));
    if (!jobNum) {
      skipped.push({ row: idx + 2, reason: "missing job number" });
      return;
    }
    const phoneRaw = clientPhone(row);
    parsed.push({
      job_number: jobNum,
      quote_number: parseInteger(quoteNumber(row)),
      invoice_numbers: invoiceNumbers(row),
      client_name: clientName(row),
      client_email: clientEmail(row),
      client_phone_raw: phoneRaw,
      client_phone_normalized: normalizePhone(phoneRaw),
      lead_source_raw: leadSource(row),
      service_street: street(row),
      service_city: city(row),
      service_province: province(row),
      service_zip: zip(row),
      title: title(row),
      line_items: lineItems(row),
      salesperson: salesperson(row),
      total_revenue: parseMoney(total(row)),
      created_date: parseJobberDate(createdDate(row)),
      scheduled_start: parseJobberDate(scheduledStart(row)),
      closed_date: parseJobberDate(closedDate(row)),
    });
  });

  return { parsed, skipped };
}
