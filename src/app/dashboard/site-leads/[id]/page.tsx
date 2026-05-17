import Link from "next/link";
import { notFound } from "next/navigation";
import { createSupabaseServer } from "@/lib/supabase/server";
import { formatPhone } from "@/lib/utils/phone";
import { formatDate, formatDateTime } from "@/lib/utils/datetime";
import {
  statusLabel,
  statusBadgeClass,
  formatServiceType,
  formatAbandonStep,
} from "@/lib/site-leads/display";
import { SiteLeadActions } from "@/components/SiteLeadActions";

export const dynamic = "force-dynamic";

interface PageProps {
  params: { id: string };
}

interface ActivityRow {
  id: string;
  created_at: string;
  type: string;
  step: string | null;
  content: string | null;
  metadata: Record<string, unknown> | null;
}

interface AttributionShape {
  gclid?: string | null;
  fbclid?: string | null;
  referrer?: string | null;
  utm_source?: string | null;
  utm_medium?: string | null;
  utm_campaign?: string | null;
  utm_term?: string | null;
  utm_content?: string | null;
  landing_page?: string | null;
  [k: string]: unknown;
}

export default async function SiteLeadDetailPage({ params }: PageProps) {
  const supabase = createSupabaseServer();

  const { data: lead } = await supabase
    .from("site_leads")
    .select("*")
    .eq("id", params.id)
    .maybeSingle();

  if (!lead) notFound();

  const { data: activities } = await supabase
    .from("site_lead_activities")
    .select("id, created_at, type, step, content, metadata")
    .eq("site_lead_id", params.id)
    .order("created_at", { ascending: false });

  const services = formatServiceType(lead.service_type as string | null);
  const attribution = (lead.attribution ?? {}) as AttributionShape;
  const fullAddress = [lead.address, lead.address2, lead.city, lead.state, lead.zip]
    .filter(Boolean)
    .join(", ");

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <Link
              href="/dashboard/site-leads"
              className="text-sm text-muted-foreground hover:underline"
            >
              ← All site leads
            </Link>
          </div>
          <h1 className="mt-1 text-2xl font-semibold">
            {[lead.first_name, lead.last_name].filter(Boolean).join(" ") || "Unnamed lead"}
          </h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <span className={statusBadgeClass(lead.lead_status as string)}>
              {statusLabel(lead.lead_status as string)}
            </span>
            {lead.lead_status === "abandoned_request" && lead.abandon_step && (
              <span className="text-xs">at {formatAbandonStep(lead.abandon_step as string)}</span>
            )}
            {lead.is_archived && (
              <span className="rounded-full bg-muted px-2 py-0.5 text-xs">archived</span>
            )}
            <span className="text-xs">· received {formatDateTime(lead.created_at as string)}</span>
          </div>
        </div>
        <SiteLeadActions
          id={lead.id as string}
          status={lead.lead_status as string}
          isArchived={!!lead.is_archived}
        />
      </header>

      <div className="grid gap-4 lg:grid-cols-2">
        {/* Contact */}
        <section className="rounded-lg border border-border p-4">
          <h2 className="mb-3 text-sm font-medium text-muted-foreground">Contact</h2>
          <dl className="space-y-2 text-sm">
            <Row k="Phone" v={formatPhone(lead.phone_normalized as string) || (lead.phone_raw as string) || "—"} />
            <Row k="Email" v={(lead.email as string) ?? "—"} />
            <Row
              k="Address"
              v={fullAddress || "—"}
            />
            <Row k="Market" v={(lead.market as string) ?? "—"} />
          </dl>
        </section>

        {/* Service request */}
        <section className="rounded-lg border border-border p-4">
          <h2 className="mb-3 text-sm font-medium text-muted-foreground">Service request</h2>
          <dl className="space-y-2 text-sm">
            <Row
              k="Services"
              v={services.length > 0 ? services.join(", ") : "—"}
            />
            <Row k="Notes" v={(lead.notes as string) ?? "—"} />
            <Row k="Source" v={(lead.source_slug as string) ?? "—"} />
            <Row k="Form token" v={(lead.form_token as string) ?? "—"} mono />
          </dl>
        </section>

        {/* Attribution */}
        <section className="rounded-lg border border-border p-4 lg:col-span-2">
          <h2 className="mb-3 text-sm font-medium text-muted-foreground">Attribution</h2>
          <dl className="grid gap-2 text-sm sm:grid-cols-2">
            <Row k="gclid" v={attribution.gclid ?? "—"} mono />
            <Row k="fbclid" v={attribution.fbclid ?? "—"} mono />
            <Row k="UTM source" v={attribution.utm_source ?? "—"} />
            <Row k="UTM medium" v={attribution.utm_medium ?? "—"} />
            <Row k="UTM campaign" v={attribution.utm_campaign ?? "—"} />
            <Row k="UTM term" v={attribution.utm_term ?? "—"} />
            <Row k="UTM content" v={attribution.utm_content ?? "—"} />
            <Row k="Referrer" v={attribution.referrer ?? "—"} mono />
            <Row k="Landing page" v={attribution.landing_page ?? "—"} mono />
          </dl>
        </section>
      </div>

      {/* Activity timeline */}
      <section className="rounded-lg border border-border p-4">
        <h2 className="mb-3 text-sm font-medium text-muted-foreground">
          Activity ({activities?.length ?? 0})
        </h2>
        {(activities ?? []).length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            No activity recorded.
          </p>
        ) : (
          <ol className="space-y-3">
            {(activities ?? []).map((a) => {
              const row = a as ActivityRow;
              return (
                <li
                  key={row.id}
                  className="flex gap-3 border-l-2 border-border pl-3"
                >
                  <div className="flex-1 text-sm">
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{row.type}</span>
                      {row.step && (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase">
                          {row.step}
                        </span>
                      )}
                      <span className="text-xs text-muted-foreground">
                        {formatDateTime(row.created_at)}
                      </span>
                    </div>
                    {row.content && (
                      <div className="mt-0.5 text-sm text-muted-foreground">{row.content}</div>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </section>
    </div>
  );
}

function Row({ k, v, mono }: { k: string; v: string; mono?: boolean }) {
  return (
    <div className="grid grid-cols-[120px_1fr] gap-2">
      <dt className="text-xs uppercase tracking-wide text-muted-foreground">{k}</dt>
      <dd className={mono ? "break-all font-mono text-xs" : "break-words text-sm"}>{v}</dd>
    </div>
  );
}
