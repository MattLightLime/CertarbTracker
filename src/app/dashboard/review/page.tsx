import { createSupabaseServer } from "@/lib/supabase/server";
import { ReviewItem } from "@/components/ReviewItem";

export const dynamic = "force-dynamic";

export default async function ReviewPage() {
  const supabase = createSupabaseServer();

  const { data: items } = await supabase
    .from("manual_review_queue")
    .select(
      "*, jobber_quotes(quote_number, client_name, client_phone_normalized, client_email, total, status, lead_source_raw, drafted_date), suggested_source:lead_sources!suggested_source_id(slug, display_name), suggested_lead:leads!suggested_lead_id(id, first_name, last_name, phone_normalized, email)",
    )
    .eq("status", "pending")
    .order("created_at", { ascending: false })
    .limit(100);

  const { data: sources } = await supabase
    .from("lead_sources")
    .select("slug, display_name")
    .eq("is_active", true)
    .order("display_name");

  return (
    <div className="space-y-4">
      <header>
        <h1 className="text-2xl font-semibold">Review queue</h1>
        <p className="text-sm text-muted-foreground">
          Quotes the matching engine wasn&apos;t confident about. Resolve to record attribution.
        </p>
      </header>

      <div className="space-y-3">
        {(items ?? []).map((item) => (
          <ReviewItem key={item.id} item={item} sources={sources ?? []} />
        ))}
        {(!items || items.length === 0) && (
          <div className="rounded-lg border border-border p-8 text-center text-sm text-muted-foreground">
            Queue empty. Run matching after each Jobber import to populate it.
          </div>
        )}
      </div>
    </div>
  );
}
