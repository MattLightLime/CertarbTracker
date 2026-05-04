import type { SupabaseClient } from "@supabase/supabase-js";

export interface SyncCounts {
  records_processed?: number;
  records_created?: number;
  records_updated?: number;
  records_skipped?: number;
  records_errored?: number;
}

export interface StartSyncArgs {
  sync_type: string;
  source_table: string;
  batch_id?: string;
  file_name?: string;
}

export async function startSync(supabase: SupabaseClient, args: StartSyncArgs): Promise<string | null> {
  const { data, error } = await supabase
    .from("data_sync_log")
    .insert({ ...args, status: "started" })
    .select("id")
    .single();
  if (error) {
    console.error("startSync failed:", error);
    return null;
  }
  return data.id as string;
}

export async function finishSync(
  supabase: SupabaseClient,
  id: string | null,
  status: "completed" | "failed" | "partial",
  counts: SyncCounts,
  errorDetails?: unknown,
): Promise<void> {
  if (!id) return;
  await supabase
    .from("data_sync_log")
    .update({
      status,
      ...counts,
      error_details: errorDetails ? JSON.parse(JSON.stringify(errorDetails)) : null,
      completed_at: new Date().toISOString(),
    })
    .eq("id", id);
}
