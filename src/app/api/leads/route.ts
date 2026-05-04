import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { normalizePhone } from "@/lib/utils/phone";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ListSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  source: z.string().optional(),
  status: z.string().optional(),
  market: z.string().optional(),
  search: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
});

/**
 * GET /api/leads — paginated list with filters.
 * POST /api/leads — manual lead creation (admin).
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const params = ListSchema.safeParse(Object.fromEntries(url.searchParams));
  if (!params.success) {
    return NextResponse.json({ error: "invalid query", issues: params.error.issues }, { status: 400 });
  }
  const { page, pageSize, source, status, market, search, from, to } = params.data;

  const supabase = createSupabaseServer();
  let query = supabase
    .from("leads")
    .select(
      "id, first_name, last_name, phone_normalized, phone_raw, email, market, status, lead_date, ingestion_source, lead_source_id, lead_sources:lead_source_id(slug,display_name)",
      { count: "exact" },
    )
    .order("lead_date", { ascending: false });

  if (source) {
    const { data: src } = await supabase.from("lead_sources").select("id").eq("slug", source).maybeSingle();
    if (src) query = query.eq("lead_source_id", src.id);
  }
  if (status) query = query.eq("status", status);
  if (market) query = query.eq("market", market);
  if (from) query = query.gte("lead_date", from);
  if (to) query = query.lte("lead_date", to);
  if (search) {
    const phone = normalizePhone(search);
    if (phone) {
      query = query.eq("phone_normalized", phone);
    } else {
      const term = `%${search.trim()}%`;
      query = query.or(
        `first_name.ilike.${term},last_name.ilike.${term},email.ilike.${term}`,
      );
    }
  }

  const fromIdx = (page - 1) * pageSize;
  const toIdx = fromIdx + pageSize - 1;
  const { data, error, count } = await query.range(fromIdx, toIdx);

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({
    data: data ?? [],
    page,
    pageSize,
    total: count ?? 0,
  });
}

const CreateSchema = z.object({
  first_name: z.string().nullish(),
  last_name: z.string().nullish(),
  phone: z.string().nullish(),
  email: z.string().email().nullish(),
  source_slug: z.string().nullish(),
  market: z.enum(["nashville", "greensboro", "atlanta"]).nullish(),
  ingestion_source: z.string().default("manual_entry"),
  external_id: z.string().nullish(),
  lead_date: z.string().nullish(),
  description: z.string().nullish(),
});

export async function POST(req: Request) {
  const supabase = createSupabaseServer();
  const body = await req.json().catch(() => null);
  const parsed = CreateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid body", issues: parsed.error.issues }, { status: 400 });
  }
  const v = parsed.data;

  let lead_source_id: string | null = null;
  if (v.source_slug) {
    const { data: src } = await supabase
      .from("lead_sources")
      .select("id")
      .eq("slug", v.source_slug)
      .maybeSingle();
    lead_source_id = src?.id ?? null;
  }

  const { data, error } = await supabase
    .from("leads")
    .insert({
      first_name: v.first_name ?? null,
      last_name: v.last_name ?? null,
      phone_normalized: normalizePhone(v.phone ?? null),
      phone_raw: v.phone ?? null,
      email: v.email ?? null,
      lead_source_id,
      source_raw: v.source_slug ?? null,
      market: v.market ?? null,
      status: "new",
      lead_date: v.lead_date ?? new Date().toISOString(),
      ingestion_source: v.ingestion_source,
      external_id: v.external_id ?? null,
      description: v.description ?? null,
    })
    .select("id")
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true, id: data.id }, { status: 201 });
}
