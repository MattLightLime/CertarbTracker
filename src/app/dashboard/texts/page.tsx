import Link from "next/link";
import { createSupabaseServer } from "@/lib/supabase/server";
import { formatPhone } from "@/lib/utils/phone";
import { formatDate, formatTime, formatDateTime, timezoneAbbreviation } from "@/lib/utils/datetime";
import { excludedPhonesFilter, loadExcludedPhones } from "@/lib/utils/excluded-phones";

export const dynamic = "force-dynamic";

interface SearchParams {
  page?: string;
  source?: string;
  direction?: string;     // inbound | outbound (default: any)
  phone?: string;         // drill into a single thread
  q?: string;             // search by name / body / phone
}

const PAGE_SIZE = 50;

interface MessageRow {
  id: string;
  source_system: string;
  external_id: string;
  direction: string;
  contact_phone_normalized: string | null;
  contact_phone_raw: string | null;
  contact_name: string | null;
  tracking_number: string | null;
  tracking_number_label: string | null;
  body: string | null;
  media_urls: string[] | null;
  message_date: string;
  lead_source_id: string | null;
  lead_sources?: { slug: string; display_name: string } | null;
}

export default async function TextsPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const supabase = createSupabaseServer();

  const { data: sources } = await supabase
    .from("lead_sources")
    .select("id, slug, display_name")
    .eq("is_active", true)
    .order("display_name");

  // Thread view — drill into a single phone number's full conversation.
  if (searchParams.phone) {
    return <ThreadView phone={searchParams.phone} />;
  }

  // Default: most-recent message per contact, sorted by recency.
  // Fetch a generous slice and group by contact_phone in JS — keeps the SQL
  // simple, avoids a window-function view for now.
  const page = Math.max(1, Number.parseInt(searchParams.page ?? "1", 10) || 1);

  let query = supabase
    .from("text_messages")
    .select(
      "id, source_system, external_id, direction, contact_phone_normalized, contact_phone_raw, contact_name, tracking_number, tracking_number_label, body, media_urls, message_date, lead_source_id, lead_sources:lead_source_id(slug, display_name)",
    )
    .order("message_date", { ascending: false });

  if (searchParams.source) {
    const src = (sources ?? []).find((s) => s.slug === searchParams.source);
    if (src) query = query.eq("lead_source_id", src.id);
  }
  if (searchParams.direction === "inbound" || searchParams.direction === "outbound") {
    query = query.eq("direction", searchParams.direction);
  }
  if (searchParams.q) {
    const term = `%${searchParams.q}%`;
    query = query.or(
      `body.ilike.${term},contact_name.ilike.${term},contact_phone_normalized.ilike.${term}`,
    );
  }

  // Excluded callers: same list used elsewhere. (No toggle here yet; texts
  // page hides them by default.)
  const filter = excludedPhonesFilter(await loadExcludedPhones(supabase));
  if (filter) query = query.not("contact_phone_normalized", "in", filter);

  // Pull enough rows to group at least PAGE_SIZE threads on this page.
  // Supabase types FK joins as arrays regardless of cardinality — runtime is
  // an object for many-to-one, hence the unknown cast (matches the convention
  // in leads/page.tsx).
  const { data: rawRows } = await query.limit(PAGE_SIZE * 6);
  const rows = (rawRows ?? []) as unknown as MessageRow[];

  // Group by contact phone (most-recent message wins per thread).
  const threads = new Map<
    string,
    { last: MessageRow; count: number; inbound: number; outbound: number }
  >();
  for (const r of rows) {
    const key = r.contact_phone_normalized ?? `raw:${r.contact_phone_raw ?? r.external_id}`;
    const entry = threads.get(key);
    if (!entry) {
      threads.set(key, {
        last: r,
        count: 1,
        inbound: r.direction === "inbound" ? 1 : 0,
        outbound: r.direction === "outbound" ? 1 : 0,
      });
    } else {
      entry.count += 1;
      if (r.direction === "inbound") entry.inbound += 1;
      else if (r.direction === "outbound") entry.outbound += 1;
      if (new Date(r.message_date) > new Date(entry.last.message_date)) {
        entry.last = r;
      }
    }
  }

  const ordered = [...threads.values()].sort(
    (a, b) => new Date(b.last.message_date).getTime() - new Date(a.last.message_date).getTime(),
  );
  const totalPages = Math.max(1, Math.ceil(ordered.length / PAGE_SIZE));
  const pageThreads = ordered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  return (
    <div className="space-y-4">
      <header className="flex items-end justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Text Messages</h1>
          <p className="text-sm text-muted-foreground">
            Conversations from GoTo and CallRail SMS. {ordered.length} thread
            {ordered.length === 1 ? "" : "s"} in view. Times in{" "}
            <strong>{timezoneAbbreviation()}</strong>.
          </p>
        </div>
      </header>

      <div className="flex flex-wrap gap-2 text-sm">
        <FilterLink
          label="All"
          active={!searchParams.source && !searchParams.direction}
          href="/dashboard/texts"
        />
        {(sources ?? []).map((s) => (
          <FilterLink
            key={s.slug}
            label={s.display_name}
            active={searchParams.source === s.slug}
            href={`/dashboard/texts?source=${s.slug}`}
          />
        ))}
        <span className="ml-2 border-l border-border pl-2"></span>
        <FilterLink
          label="Inbound"
          active={searchParams.direction === "inbound"}
          href="/dashboard/texts?direction=inbound"
        />
        <FilterLink
          label="Outbound"
          active={searchParams.direction === "outbound"}
          href="/dashboard/texts?direction=outbound"
        />
      </div>

      <form action="/dashboard/texts" method="get" className="flex gap-2">
        <input
          name="q"
          defaultValue={searchParams.q ?? ""}
          placeholder="Search message body, name, or phone..."
          className="flex-1 rounded-md border border-border bg-background px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
        />
        {searchParams.source && <input type="hidden" name="source" value={searchParams.source} />}
        {searchParams.direction && <input type="hidden" name="direction" value={searchParams.direction} />}
        <button type="submit" className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted">
          Search
        </button>
      </form>

      <div className="overflow-hidden rounded-lg border border-border">
        <table className="min-w-full text-sm">
          <thead className="bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="px-3 py-2">Last activity</th>
              <th className="px-3 py-2">Contact</th>
              <th className="px-3 py-2">Phone</th>
              <th className="px-3 py-2">Latest message</th>
              <th className="px-3 py-2">Tracking #</th>
              <th className="px-3 py-2">Source</th>
              <th className="px-3 py-2 text-right">Messages</th>
            </tr>
          </thead>
          <tbody>
            {pageThreads.map(({ last, count, inbound, outbound }) => {
              const phone = last.contact_phone_normalized;
              const threadHref = phone
                ? `/dashboard/texts?phone=${phone}`
                : `/dashboard/texts?phone=raw:${last.contact_phone_raw ?? last.external_id}`;
              const src = last.lead_sources;
              return (
                <tr key={last.id} className="border-t border-border hover:bg-muted/30">
                  <td className="px-3 py-2 text-xs">
                    <div>{formatDate(last.message_date)}</div>
                    <div className="text-muted-foreground">{formatTime(last.message_date)}</div>
                  </td>
                  <td className="px-3 py-2">
                    <Link href={threadHref} className="hover:underline">
                      {last.contact_name || "—"}
                    </Link>
                  </td>
                  <td className="px-3 py-2 font-mono text-xs">
                    {formatPhone(phone) || last.contact_phone_raw || "—"}
                  </td>
                  <td className="px-3 py-2 text-xs">
                    <DirectionGlyph dir={last.direction} />
                    <span className="ml-1">{truncate(last.body ?? "", 80) || <span className="text-muted-foreground">(no body)</span>}</span>
                  </td>
                  <td className="px-3 py-2 font-mono text-xs">
                    {formatPhone(last.tracking_number) || "—"}
                  </td>
                  <td className="px-3 py-2 text-xs">
                    {src?.display_name ?? <span className="text-muted-foreground">unattributed</span>}
                    <div className="text-muted-foreground">via {last.source_system}</div>
                  </td>
                  <td className="px-3 py-2 text-right text-xs">
                    {count}
                    <div className="text-muted-foreground">
                      ↓{inbound} ↑{outbound}
                    </div>
                  </td>
                </tr>
              );
            })}
            {pageThreads.length === 0 && (
              <tr>
                <td colSpan={7} className="px-3 py-12 text-center text-muted-foreground">
                  No text messages yet. Once GoTo / CallRail SMS webhooks fire,
                  conversations will appear here.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {totalPages > 1 && (
        <div className="flex items-center justify-end gap-2 text-sm">
          <Link
            href={pageHref(searchParams, Math.max(1, page - 1))}
            className={
              page === 1
                ? "pointer-events-none opacity-40"
                : "rounded-md border border-border px-3 py-1 hover:bg-muted"
            }
          >
            Prev
          </Link>
          <span className="text-muted-foreground">
            Page {page} of {totalPages}
          </span>
          <Link
            href={pageHref(searchParams, Math.min(totalPages, page + 1))}
            className={
              page === totalPages
                ? "pointer-events-none opacity-40"
                : "rounded-md border border-border px-3 py-1 hover:bg-muted"
            }
          >
            Next
          </Link>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Thread drilldown — full message list for one contact phone
// ---------------------------------------------------------------------------

async function ThreadView({ phone }: { phone: string }) {
  const supabase = createSupabaseServer();
  const phoneNorm = phone.startsWith("raw:") ? null : phone;

  let query = supabase
    .from("text_messages")
    .select(
      "id, source_system, external_id, direction, contact_phone_normalized, contact_phone_raw, contact_name, tracking_number, tracking_number_label, body, media_urls, message_date, lead_source_id, lead_sources:lead_source_id(slug, display_name)",
    )
    .order("message_date", { ascending: true });

  if (phoneNorm) {
    query = query.eq("contact_phone_normalized", phoneNorm);
  } else {
    // Raw fallback for messages with un-normalizable phones (rare).
    const rawValue = phone.slice("raw:".length);
    query = query.eq("contact_phone_raw", rawValue);
  }

  const { data: messages } = await query;
  const rows = (messages ?? []) as unknown as MessageRow[];
  const display = rows[0]?.contact_name || formatPhone(phoneNorm) || phoneNorm || phone;

  return (
    <div className="space-y-4">
      <header className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold">{display}</h1>
          <p className="text-sm text-muted-foreground">
            {rows.length} message{rows.length === 1 ? "" : "s"}
            {phoneNorm ? ` · ${formatPhone(phoneNorm)}` : ""}
          </p>
        </div>
        <Link
          href="/dashboard/texts"
          className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted"
        >
          ← Back to all threads
        </Link>
      </header>

      <div className="space-y-3 rounded-lg border border-border p-4">
        {rows.length === 0 && (
          <p className="text-center text-sm text-muted-foreground py-8">
            No messages found for this contact.
          </p>
        )}
        {rows.map((m) => {
          const isInbound = m.direction === "inbound";
          return (
            <div
              key={m.id}
              className={`flex ${isInbound ? "justify-start" : "justify-end"}`}
            >
              <div
                className={`max-w-[75%] rounded-2xl px-3 py-2 text-sm ${
                  isInbound
                    ? "bg-muted text-foreground"
                    : "bg-emerald-500/15 text-emerald-900 dark:text-emerald-200"
                }`}
              >
                <div className="whitespace-pre-wrap break-words">
                  {m.body || <em className="text-muted-foreground">(no body)</em>}
                </div>
                {m.media_urls && m.media_urls.length > 0 && (
                  <ul className="mt-1 list-disc pl-4 text-xs">
                    {m.media_urls.map((u, i) => (
                      <li key={i}>
                        <a href={u} target="_blank" rel="noreferrer" className="underline">
                          attachment {i + 1}
                        </a>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="mt-1 text-[10px] uppercase tracking-wide text-muted-foreground">
                  {formatDateTime(m.message_date)} · {m.source_system}
                  {m.tracking_number ? ` · ${formatPhone(m.tracking_number)}` : ""}
                  {m.lead_sources?.display_name ? ` · ${m.lead_sources.display_name}` : ""}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function FilterLink({ label, active, href }: { label: string; active: boolean; href: string }) {
  return (
    <Link
      href={href}
      className={
        active
          ? "rounded-md bg-accent px-3 py-1 text-accent-foreground"
          : "rounded-md border border-border px-3 py-1 hover:bg-muted"
      }
    >
      {label}
    </Link>
  );
}

function DirectionGlyph({ dir }: { dir: string }) {
  if (dir === "inbound") {
    return <span className="rounded bg-blue-500/15 px-1.5 py-0.5 text-[10px] uppercase text-blue-600">in</span>;
  }
  if (dir === "outbound") {
    return <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] uppercase text-emerald-600">out</span>;
  }
  return <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground">{dir}</span>;
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n).trimEnd() + "…";
}

function pageHref(sp: SearchParams, p: number): string {
  const q = new URLSearchParams();
  if (sp.source) q.set("source", sp.source);
  if (sp.direction) q.set("direction", sp.direction);
  if (sp.q) q.set("q", sp.q);
  q.set("page", String(p));
  return `/dashboard/texts?${q.toString()}`;
}
