"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils/cn";

const NAV: { href: string; label: string }[] = [
  { href: "/dashboard", label: "Dashboard" },
  { href: "/dashboard/calls", label: "Inbound Calls" },
  { href: "/dashboard/texts", label: "Text Messages" },
  { href: "/dashboard/site-leads", label: "Site Leads" },
  { href: "/dashboard/leads", label: "All Leads" },
  { href: "/dashboard/attribution", label: "Jobber Attribution" },
  { href: "/dashboard/review", label: "Missed Call Followup" },
  { href: "/dashboard/import", label: "Import / Sync" },
  { href: "/dashboard/spend", label: "Marketing Spend" },
  { href: "/dashboard/settings", label: "Settings" },
];

export function Sidebar() {
  const pathname = usePathname();
  return (
    <aside className="flex w-60 flex-col border-r border-border bg-muted/40">
      <div className="px-5 py-5">
        <h1 className="text-sm font-semibold">Certarb Lead Tracker</h1>
        <p className="text-xs text-muted-foreground">Single Pane of Glass</p>
      </div>
      <nav className="flex-1 space-y-0.5 px-2">
        {NAV.map((item) => {
          const active = pathname === item.href || (item.href !== "/dashboard" && pathname.startsWith(item.href));
          return (
            <Link
              key={item.href}
              href={item.href}
              className={cn(
                "block rounded-md px-3 py-2 text-sm transition-colors",
                active
                  ? "bg-accent text-accent-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              {item.label}
            </Link>
          );
        })}
      </nav>
    </aside>
  );
}
