import { createSupabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const supabase = createSupabaseServer();
  const { data: sources } = await supabase
    .from("lead_sources")
    .select("*")
    .order("display_name");

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Settings</h1>
        <p className="text-sm text-muted-foreground">
          Lead source configuration. Edits go through <code>/api/sources</code>.
        </p>
      </header>

      <section>
        <h2 className="mb-3 text-sm font-medium">Lead sources</h2>
        <div className="overflow-x-auto rounded-lg border border-border">
          <table className="min-w-full text-sm">
            <thead className="bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-3 py-2">Slug</th>
                <th className="px-3 py-2">Display name</th>
                <th className="px-3 py-2">Type</th>
                <th className="px-3 py-2">Tracking</th>
                <th className="px-3 py-2">CallRail #</th>
                <th className="px-3 py-2">GoTo label</th>
                <th className="px-3 py-2">Market</th>
                <th className="px-3 py-2">Active</th>
              </tr>
            </thead>
            <tbody>
              {(sources ?? []).map((s) => (
                <tr key={s.id} className="border-t border-border">
                  <td className="px-3 py-2 font-mono text-xs">{s.slug}</td>
                  <td className="px-3 py-2">{s.display_name}</td>
                  <td className="px-3 py-2 text-xs">{s.source_type}</td>
                  <td className="px-3 py-2 text-xs">{s.tracking_method}</td>
                  <td className="px-3 py-2 text-xs">{s.callrail_number ?? "—"}</td>
                  <td className="px-3 py-2 text-xs">{s.goto_label ?? "—"}</td>
                  <td className="px-3 py-2 text-xs">{s.market ?? "—"}</td>
                  <td className="px-3 py-2 text-xs">{s.is_active ? "yes" : "no"}</td>
                </tr>
              ))}
              {(!sources || sources.length === 0) && (
                <tr>
                  <td colSpan={8} className="px-3 py-8 text-center text-muted-foreground">
                    Run the seed migration to populate sources.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          To wire up CallRail attribution, set <code>callrail_number</code> on each source to the
          10-digit normalized tracking number CallRail sends in the webhook payload.
        </p>
      </section>
    </div>
  );
}
