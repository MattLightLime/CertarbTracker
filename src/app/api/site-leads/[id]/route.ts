import { NextResponse } from "next/server";
import { z } from "zod";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * PATCH /api/site-leads/[id]
 *
 * Updates a site lead's workflow state. Used by the detail page's status
 * buttons and archive toggle. Body accepts a subset of:
 *   - lead_status: one of the five workflow statuses
 *   - is_archived: boolean
 *
 * Authenticated users only. Each status change also drops a row into
 * site_lead_activities so the timeline records the manual move.
 */

const BodySchema = z.object({
  lead_status: z
    .enum([
      "request_submitted",
      "estimate_sent",
      "appointment_scheduled",
      "signed_estimate",
      "abandoned_request",
    ])
    .optional(),
  is_archived: z.boolean().optional(),
});

export async function PATCH(req: Request, { params }: { params: { id: string } }) {
  const auth = createSupabaseServer();
  const {
    data: { user },
  } = await auth.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const parsed = BodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid body", issues: parsed.error.issues },
      { status: 400 },
    );
  }
  const { lead_status, is_archived } = parsed.data;
  if (lead_status === undefined && is_archived === undefined) {
    return NextResponse.json({ error: "no fields to update" }, { status: 400 });
  }

  const admin = createSupabaseAdmin();

  // Read existing row so we can record the transition in activities.
  const { data: existing } = await admin
    .from("site_leads")
    .select("id, lead_status, is_archived")
    .eq("id", params.id)
    .maybeSingle();
  if (!existing) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const patch: Record<string, unknown> = {};
  if (lead_status !== undefined) {
    patch.lead_status = lead_status;
    // Moving back to abandoned should preserve abandon_step; moving to any
    // forward state clears it (the lead is no longer mid-funnel).
    if (lead_status !== "abandoned_request") patch.abandon_step = null;
  }
  if (is_archived !== undefined) patch.is_archived = is_archived;

  const { error: updErr } = await admin
    .from("site_leads")
    .update(patch)
    .eq("id", params.id);
  if (updErr) {
    return NextResponse.json({ error: updErr.message }, { status: 500 });
  }

  // Record the transition(s) so the timeline shows what changed.
  const activities: Array<{
    site_lead_id: string;
    type: string;
    content: string;
    metadata: Record<string, unknown>;
  }> = [];
  if (lead_status !== undefined && lead_status !== existing.lead_status) {
    activities.push({
      site_lead_id: params.id,
      type: "status_changed",
      content: `Status moved from ${existing.lead_status} → ${lead_status}`,
      metadata: {
        source: "admin",
        from: existing.lead_status,
        to: lead_status,
        user_email: user.email ?? null,
      },
    });
  }
  if (is_archived !== undefined && is_archived !== existing.is_archived) {
    activities.push({
      site_lead_id: params.id,
      type: is_archived ? "archived" : "unarchived",
      content: is_archived ? "Lead archived" : "Lead unarchived",
      metadata: { source: "admin", user_email: user.email ?? null },
    });
  }
  if (activities.length > 0) {
    await admin.from("site_lead_activities").insert(activities);
  }

  return NextResponse.json({ ok: true });
}
