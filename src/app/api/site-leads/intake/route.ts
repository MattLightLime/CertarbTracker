import { NextResponse } from "next/server";
import { z } from "zod";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { normalizePhone } from "@/lib/utils/phone";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/site-leads/intake
 *
 * Progressive intake for the estimate-widget on certifiedarboristtreeservice.com
 * (ported from bcmaconnect). The widget mints a stable `form_token` on the
 * first step and replays it on every subsequent step so we update the same
 * row instead of creating duplicates.
 *
 * Request body (all fields optional except `form_token`):
 *   {
 *     "form_token":   "<client-generated uuid>",
 *     "step":         "contact_info" | "address" | "media" | "submit" | string,
 *     "lead_status":  "abandoned_request" | "request_submitted" | ...,
 *
 *     "first_name", "last_name", "email", "phone",
 *     "service_type",         // comma-separated multi-select
 *     "address", "address2", "city", "state", "zip",
 *     "market", "notes",
 *
 *     "attribution": { gclid, fbclid, referrer, utm_*, landing_page }
 *   }
 *
 * Headers (optional, recommended in production):
 *   x-form-secret: <FORM_WEBHOOK_SECRET>
 *
 * Behavior:
 *   - Upserts site_leads by form_token.
 *   - lead_status defaults to 'abandoned_request' on first sight; the widget
 *     should set it to 'request_submitted' on final submit. When the widget
 *     transitions to request_submitted we clear abandon_step.
 *   - Appends a row to site_lead_activities recording the step + payload.
 */

const AttributionSchema = z
  .object({
    gclid: z.string().nullish(),
    fbclid: z.string().nullish(),
    referrer: z.string().nullish(),
    utm_source: z.string().nullish(),
    utm_medium: z.string().nullish(),
    utm_campaign: z.string().nullish(),
    utm_term: z.string().nullish(),
    utm_content: z.string().nullish(),
    landing_page: z.string().nullish(),
  })
  .partial()
  .passthrough();

const IntakeSchema = z.object({
  form_token: z.string().min(1),
  step: z.string().nullish(),
  lead_status: z
    .enum([
      "abandoned_request",
      "request_submitted",
      "estimate_sent",
      "appointment_scheduled",
      "signed_estimate",
    ])
    .nullish(),

  first_name: z.string().nullish(),
  last_name: z.string().nullish(),
  email: z.string().email().nullish().or(z.literal("")),
  phone: z.string().nullish(),

  service_type: z.string().nullish(),

  address: z.string().nullish(),
  address2: z.string().nullish(),
  city: z.string().nullish(),
  state: z.string().nullish(),
  zip: z.string().nullish(),

  market: z.string().nullish(),
  notes: z.string().nullish(),

  attribution: AttributionSchema.nullish(),
  source_slug: z.string().nullish(),
});

type Patch = {
  first_name?: string | null;
  last_name?: string | null;
  email?: string | null;
  phone_raw?: string | null;
  phone_normalized?: string | null;
  service_type?: string | null;
  address?: string | null;
  address2?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
  market?: string | null;
  notes?: string | null;
  attribution?: Record<string, unknown> | null;
  source_slug?: string;
  lead_status?: string;
  abandon_step?: string | null;
  raw_data?: Record<string, unknown>;
};

export async function POST(req: Request) {
  const expected = process.env.FORM_WEBHOOK_SECRET;
  if (expected) {
    const got = req.headers.get("x-form-secret");
    if (got !== expected) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
  }

  const body = await req.json().catch(() => null);
  const parsed = IntakeSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid body", issues: parsed.error.issues },
      { status: 400 },
    );
  }
  const v = parsed.data;
  const supabase = createSupabaseAdmin();

  const { data: existing } = await supabase
    .from("site_leads")
    .select("id, lead_status")
    .eq("form_token", v.form_token)
    .maybeSingle();

  const alreadySubmitted = existing?.lead_status === "request_submitted";

  // Only set fields the client actually sent — never overwrite with NULL just
  // because the current step didn't include them.
  const patch: Patch = { raw_data: v };
  if (v.first_name !== undefined && v.first_name !== null) patch.first_name = v.first_name;
  if (v.last_name !== undefined && v.last_name !== null) patch.last_name = v.last_name;
  if (v.email !== undefined && v.email !== null && v.email !== "") patch.email = v.email;
  if (v.phone !== undefined && v.phone !== null) {
    patch.phone_raw = v.phone;
    patch.phone_normalized = normalizePhone(v.phone);
  }
  if (v.service_type !== undefined && v.service_type !== null) patch.service_type = v.service_type;
  if (v.address !== undefined && v.address !== null) patch.address = v.address;
  if (v.address2 !== undefined && v.address2 !== null) patch.address2 = v.address2;
  if (v.city !== undefined && v.city !== null) patch.city = v.city;
  if (v.state !== undefined && v.state !== null) patch.state = v.state;
  if (v.zip !== undefined && v.zip !== null) patch.zip = v.zip;
  if (v.market !== undefined && v.market !== null) patch.market = v.market;
  if (v.notes !== undefined && v.notes !== null) patch.notes = v.notes;
  if (v.attribution) patch.attribution = v.attribution;
  if (v.source_slug) patch.source_slug = v.source_slug;

  // Status + abandon_step lifecycle: the widget controls these explicitly.
  // Don't regress a completed lead back to abandoned_request — only allow
  // forward transitions if the widget keeps posting after the final submit.
  if (v.lead_status) {
    if (!alreadySubmitted || v.lead_status !== "abandoned_request") {
      patch.lead_status = v.lead_status;
    }
    patch.abandon_step = v.lead_status === "request_submitted" ? null : (v.step ?? null);
  } else if (v.step && !alreadySubmitted) {
    patch.abandon_step = v.step;
  }

  let row: { id: string } | null = null;
  let isNew = false;

  if (existing) {
    const { data, error } = await supabase
      .from("site_leads")
      .update(patch)
      .eq("id", existing.id)
      .select("id")
      .single();
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    row = data;
  } else {
    const insertPayload = {
      form_token: v.form_token,
      lead_status: patch.lead_status ?? "abandoned_request",
      ...patch,
    };
    const { data, error } = await supabase
      .from("site_leads")
      .insert(insertPayload)
      .select("id")
      .single();
    if (error) {
      // TOCTOU: a concurrent request for the same form_token won the race.
      // Fall back to update by token so we don't lose this step's data.
      if (error.code === "23505") {
        const { data: upd, error: updErr } = await supabase
          .from("site_leads")
          .update(patch)
          .eq("form_token", v.form_token)
          .select("id")
          .single();
        if (updErr) return NextResponse.json({ error: updErr.message }, { status: 500 });
        row = upd;
      } else {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
    } else {
      row = data;
      isNew = true;
    }
  }

  if (row) {
    await supabase.from("site_lead_activities").insert({
      site_lead_id: row.id,
      type: isNew ? "created" : v.lead_status === "request_submitted" ? "completed" : "updated",
      step: v.step ?? null,
      content: isNew
        ? "Lead created from website estimate widget"
        : v.lead_status === "request_submitted"
          ? "Lead submitted from website estimate widget"
          : `Lead updated from website estimate widget (${v.step ?? "unknown step"})`,
      metadata: {
        source: "estimate_widget",
        step: v.step ?? null,
        service_type: v.service_type ?? null,
        lead_status: v.lead_status ?? null,
      },
    });
  }

  return NextResponse.json({ ok: true, id: row?.id, created: isNew });
}
