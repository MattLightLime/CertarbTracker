"use client";

import { useRouter } from "next/navigation";
import { createSupabaseBrowser } from "@/lib/supabase/client";

export function LogoutButton() {
  const router = useRouter();
  return (
    <button
      type="button"
      onClick={async () => {
        const supabase = createSupabaseBrowser();
        await supabase.auth.signOut();
        router.replace("/login");
        router.refresh();
      }}
      className="rounded-md border border-border px-3 py-1 text-xs hover:bg-muted"
    >
      Sign out
    </button>
  );
}
