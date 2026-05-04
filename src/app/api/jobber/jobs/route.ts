import { NextResponse } from "next/server";
import { z } from "zod";
import { createSupabaseServer } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const QuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  q: z.string().optional(),
});

export async function GET(req: Request) {
  const url = new URL(req.url);
  const params = QuerySchema.safeParse(Object.fromEntries(url.searchParams));
  if (!params.success) {
    return NextResponse.json({ error: "invalid query", issues: params.error.issues }, { status: 400 });
  }
  const supabase = createSupabaseServer();
  let query = supabase
    .from("jobber_jobs")
    .select("*", { count: "exact" })
    .order("created_date", { ascending: false, nullsFirst: false });

  if (params.data.q) {
    const term = `%${params.data.q}%`;
    query = query.or(`client_name.ilike.${term},client_phone_normalized.ilike.${term}`);
  }

  const fromIdx = (params.data.page - 1) * params.data.pageSize;
  const { data, count, error } = await query.range(fromIdx, fromIdx + params.data.pageSize - 1);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ data: data ?? [], total: count ?? 0, ...params.data });
}
