import { NextResponse } from "next/server";
import { z } from "zod";
import { createSupabaseServer } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PatchSchema = z.object({
  handled: z.boolean(),
  note: z.string().nullish(),
});

/**
 * PATCH /api/calls/[id]
 *
 * Toggle a call_records row's handled state and attach a note. The
 * authenticated user is recorded in handled_by / handled_at; on unmark
 * we clear those audit fields.
 */
export async function PATCH(
  req: Request,
  { params }: { params: { id: string } },
) {
  const supabase = createSupabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const parsed = PatchSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid body", issues: parsed.error.issues },
      { status: 400 },
    );
  }
  const { handled, note } = parsed.data;

  const update: Record<string, unknown> = handled
    ? {
        handled: true,
        handled_at: new Date().toISOString(),
        handled_by: user.id,
        handled_by_email: user.email ?? null,
        handled_note: note ?? null,
      }
    : {
        handled: false,
        handled_at: null,
        handled_by: null,
        handled_by_email: null,
        handled_note: null,
      };

  const { error } = await supabase
    .from("call_records")
    .update(update)
    .eq("id", params.id);
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
