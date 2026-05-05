import { notFound } from "next/navigation";
import Link from "next/link";
import { createSupabaseServer } from "@/lib/supabase/server";
import { formatPhone } from "@/lib/utils/phone";
import { formatDateTime } from "@/lib/utils/datetime";

export const dynamic = "force-dynamic";

export default async function LeadDetailPage({
  params,
}: {
  params: { id: string };
}) {
  const supabase = createSupabaseServer();
  const { data: lead } = await supabase
    .from("leads")
    .select(
      "*, lead_sources:lead_source_id(slug,display_name), lead_quote_matches(*, jobber_quotes(*))",
    )
    .eq("id", params.id)
    .maybeSingle();

  if (!lead) notFound();

  const matches = (lead as unknown as { lead_quote_matches?: unknown[] }).lead_quote_matches ?? [];
  const source = (lead as unknown as { lead_sources?: { display_name?: string } | null }).lead_sources;

  return (
    <div className="space-y-6">
      <header>
        <Link href="/dashboard/leads" className="text-xs text-muted-foreground hover:underline">
          ← All Leads
        </Link>
        <h1 className="mt-1 text-2xl font-semibold">
          {[lead.first_name, lead.last_name].filter(Boolean).join(" ") || "Unnamed lead"}
        </h1>
        <p className="text-sm text-muted-foreground">
          {source?.display_name ?? "unattributed"} ·{" "}
          {formatDateTime(lead.lead_date)} · ingested via{" "}
          <code>{lead.ingestion_source}</code>
        </p>
      </header>

      <section className="grid gap-4 md:grid-cols-2">
        <Card title="Contact">
          <Field label="Phone" value={formatPhone(lead.phone_normalized) || lead.phone_raw} />
          <Field label="Email" value={lead.email} />
          <Field label="Market" value={lead.market} />
          <Field label="Status" value={lead.status} />
        </Card>
        <Card title="Service location">
          <Field label="Street" value={lead.street} />
          <Field label="City" value={lead.city} />
          <Field label="State" value={lead.state} />
          <Field label="Zip" value={lead.zip} />
        </Card>
      </section>

      <section className="rounded-lg border border-border p-4">
        <h2 className="mb-3 text-sm font-medium">Matched Jobber quotes</h2>
        {matches.length === 0 ? (
          <p className="text-sm text-muted-foreground">No matches yet.</p>
        ) : (
          <table className="min-w-full text-sm">
            <thead className="text-left text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="py-1 pr-3">Quote #</th>
                <th className="py-1 pr-3">Status</th>
                <th className="py-1 pr-3">Total</th>
                <th className="py-1 pr-3">Method</th>
                <th className="py-1 pr-3">Confidence</th>
              </tr>
            </thead>
            <tbody>
              {matches.map((m) => {
                const match = m as {
                  id: string;
                  match_method: string;
                  match_confidence: number;
                  status: string;
                  jobber_quotes: { quote_number: number; status: string; total: number | null } | null;
                };
                return (
                  <tr key={match.id} className="border-t border-border">
                    <td className="py-1 pr-3">{match.jobber_quotes?.quote_number}</td>
                    <td className="py-1 pr-3">{match.jobber_quotes?.status}</td>
                    <td className="py-1 pr-3">
                      {match.jobber_quotes?.total != null
                        ? `$${Number(match.jobber_quotes.total).toLocaleString()}`
                        : "—"}
                    </td>
                    <td className="py-1 pr-3 text-xs">{match.match_method}</td>
                    <td className="py-1 pr-3 text-xs">
                      {(Number(match.match_confidence) * 100).toFixed(0)}% · {match.status}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      {lead.description && (
        <section className="rounded-lg border border-border p-4">
          <h2 className="mb-2 text-sm font-medium">Description</h2>
          <p className="whitespace-pre-wrap text-sm">{lead.description}</p>
        </section>
      )}
    </div>
  );
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-border p-4">
      <h2 className="mb-3 text-sm font-medium">{title}</h2>
      <dl className="grid grid-cols-2 gap-2 text-sm">{children}</dl>
    </div>
  );
}

function Field({ label, value }: { label: string; value: string | null | undefined }) {
  return (
    <>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd>{value || <span className="text-muted-foreground">—</span>}</dd>
    </>
  );
}
