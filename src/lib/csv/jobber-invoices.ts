import { normalizePhone } from "@/lib/utils/phone";
import {
  makeHeaderLookup,
  parseInteger,
  parseJobberDate,
  parseMoney,
  pick,
} from "./common";

export interface ParsedInvoiceRow {
  invoice_number: number;
  job_numbers: string | null;
  client_name: string | null;
  client_email: string | null;
  client_phone_raw: string | null;
  client_phone_normalized: string | null;
  lead_source_raw: string | null;
  subject: string | null;
  status: string;
  line_items: string | null;
  pre_tax_total: number | null;
  total: number | null;
  tip: number | null;
  balance: number | null;
  deposit: number | null;
  discount: number | null;
  tax_amount: number | null;
  created_date: string | null;
  issued_date: string | null;
  due_date: string | null;
  paid_date: string | null;
}

export function parseJobberInvoices(rows: Record<string, unknown>[]): {
  parsed: ParsedInvoiceRow[];
  skipped: { row: number; reason: string }[];
} {
  if (rows.length === 0) return { parsed: [], skipped: [] };
  const headers = Object.keys(rows[0]);
  const lookup = makeHeaderLookup(headers);

  const num = pick(lookup, "Invoice #", "Invoice Number");
  const jobNumbers = pick(lookup, "Job #s", "Job Numbers");
  const clientName = pick(lookup, "Client name", "Client");
  const clientEmail = pick(lookup, "Client email", "Email");
  const clientPhone = pick(lookup, "Client phone", "Phone");
  const leadSource = pick(lookup, "Lead source");
  const subject = pick(lookup, "Subject", "Title");
  const status = pick(lookup, "Status");
  const lineItems = pick(lookup, "Line items");
  const preTaxTotal = pick(lookup, "Pre-tax total", "Pre tax total", "Pre-tax total ($)");
  const total = pick(lookup, "Total", "Total ($)");
  const tip = pick(lookup, "Tip", "Tip ($)");
  const balance = pick(lookup, "Balance", "Balance ($)");
  const deposit = pick(lookup, "Deposit", "Deposit ($)");
  const discount = pick(lookup, "Discount", "Discount ($)");
  const taxAmount = pick(lookup, "Tax", "Tax amount", "Tax ($)");
  const createdDate = pick(lookup, "Created date");
  const issuedDate = pick(lookup, "Issued date", "Sent date");
  const dueDate = pick(lookup, "Due date");
  const paidDate = pick(lookup, "Paid date", "Payment date");

  const parsed: ParsedInvoiceRow[] = [];
  const skipped: { row: number; reason: string }[] = [];

  rows.forEach((row, idx) => {
    const invoiceNum = parseInteger(num(row));
    if (!invoiceNum) {
      skipped.push({ row: idx + 2, reason: "missing invoice number" });
      return;
    }
    const phoneRaw = clientPhone(row);
    parsed.push({
      invoice_number: invoiceNum,
      job_numbers: jobNumbers(row),
      client_name: clientName(row),
      client_email: clientEmail(row),
      client_phone_raw: phoneRaw,
      client_phone_normalized: normalizePhone(phoneRaw),
      lead_source_raw: leadSource(row),
      subject: subject(row),
      status: status(row) ?? "Awaiting Payment",
      line_items: lineItems(row),
      pre_tax_total: parseMoney(preTaxTotal(row)),
      total: parseMoney(total(row)),
      tip: parseMoney(tip(row)),
      balance: parseMoney(balance(row)),
      deposit: parseMoney(deposit(row)),
      discount: parseMoney(discount(row)),
      tax_amount: parseMoney(taxAmount(row)),
      created_date: parseJobberDate(createdDate(row)),
      issued_date: parseJobberDate(issuedDate(row)),
      due_date: parseJobberDate(dueDate(row)),
      paid_date: parseJobberDate(paidDate(row)),
    });
  });

  return { parsed, skipped };
}
