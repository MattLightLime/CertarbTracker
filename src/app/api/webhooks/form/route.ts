import { NextResponse } from "next/server";
import { z } from "zod";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { normalizePhone } from "@/lib/utils/phone";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const FormSchema = z.object({
  first_name: z.string().nullish(),
  last_name: z.string().nullish(),
  name: z.string().nullish(), // "Full Name" alternative
  phone: z.string().nullish(),
  email: z.string().email().nullish(),
  street: z.string().nullish(),
  city: z.string().nullish(),
  state: z.string().nullish(),
  zip: z.string().nullish(),
  job_type: z.string().nullish(),
  description: z.string().nullish(),
  source_slug: z.string().default("website_main"),
  market: z.enum(["nashville", "greensboro", "atlanta"]).nullish(),
  external_id: z.string().nullish(),
  utm_source: z.string().nullish(),
  utm_medium: z.string().nullish(),
  utm_campaign: z.string().nullish(),
  utm_term: z.string().nullish(),
  utm_content: z.string().nullish(),
  submitted_at: z.string().nullish(),
});

/**
 * POST /api/webhooks/form
 *
 * Generic website form receiver. Used by both the main marketing site and
 * the Nashville site. Pass `source_slug` to control attribution
 * ('website_main' or 'website_nashville'). UTM params are stored in raw_data
 * and used as a hint when source_slug is omitted.
 */
export async function POST(req: Request) {
  const expected = process.env.FORM_WEBHOOK_SECRET;
  if (expected) {
    const got = req.headers.get("x-form-secret");
    if (got !== expected) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
  }

  const body = await req.json().catch(() => null);
  const parsed = FormSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid body", issues: parsed.error.issues },
      { status: 400 },
    );
  }
  const v = parsed.data;
  const supabase = createSupabaseAdmin();

  // Resolve source. Honor explicit slug; fall back to UTM hint for paid traffic.
  let sourceSlug = v.source_slug;
  if (v.utm_source && /google.*ads|adwords/i.test(v.utm_source)) sourceSlug = "google_ads";
  if (v.utm_source && /facebook|meta/i.test(v.utm_source)) sourceSlug = "facebook_ads";

  const { data: src } = await supabase
    .from("lead_sources")
    .select("id")
    .eq("slug", sourceSlug)
    .maybeSingle();

  // Split name if first/last not given but a "name" is.
  let first = v.first_name ?? null;
  let last = v.last_name ?? null;
  if (!first && !last && v.name) {
    const parts = v.name.trim().split(/\s+/);
    first = parts[0] ?? null;
    last = parts.slice(1).join(" ") || null;
  }

  // Idempotency: if no external_id given, use a hash of phone+email+timestamp bucket.
  const phoneNorm = normalizePhone(v.phone ?? null);
  const externalId =
    v.external_id ??
    `${phoneNorm ?? "no-phone"}|${v.email ?? "no-email"}|${(v.submitted_at ?? new Date().toISOString()).slice(0, 16)}`;

  const { data, error } = await supabase
    .from("leads")
    .upsert(
      {
        first_name: first,
        last_name: last,
        phone_normalized: phoneNorm,
        phone_raw: v.phone ?? null,
        email: v.email ?? null,
        lead_source_id: src?.id ?? null,
        source_raw: sourceSlug,
        market: v.market ?? null,
        status: "new",
        lead_date: v.submitted_at ?? new Date().toISOString(),
        ingestion_source: "web_form",
        external_id: externalId,
        raw_data: v,
        street: v.street ?? null,
        city: v.city ?? null,
        state: v.state ?? null,
        zip: v.zip ?? null,
        job_type: v.job_type ?? null,
        description: v.description ?? null,
      },
      { onConflict: "ingestion_source,external_id" },
    )
    .select("id")
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true, id: data.id });
}
