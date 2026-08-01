"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { CalendarDays, Receipt, Settings, Wallet } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Dashboard navigation, BLUEPRINT.md §6.
 *
 * A client component only because the active link needs `usePathname()`.
 *
 * `showOwnerLinks` hides Billing and Settings from a MANAGER. That is **UX, not security** —
 * `/api/org` PUT and everything under /dashboard/billing check `requireRole("OWNER")` server
 * side, and a MANAGER who types the URL still gets the no-access panel rather than the page.
 */

type NavItem = {
  href: string;
  label: string;
  icon: typeof CalendarDays;
  ownerOnly?: boolean;
};

const ITEMS: readonly NavItem[] = [
  { href: "/dashboard", label: "Events", icon: CalendarDays },
  { href: "/dashboard/orders", label: "Orders", icon: Receipt },
  { href: "/dashboard/billing", label: "Billing", icon: Wallet, ownerOnly: true },
  { href: "/dashboard/settings", label: "Settings", icon: Settings, ownerOnly: true },
];

export function DashboardNav({
  orgName,
  roleLabel,
  showOwnerLinks,
  accountSlot,
}: {
  orgName: string;
  roleLabel: string;
  showOwnerLinks: boolean;
  accountSlot?: ReactNode;
}) {
  const pathname = usePathname();
  const items = ITEMS.filter((item) => showOwnerLinks || !item.ownerOnly);

  return (
    <header className="border-b border-border bg-card">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-3 px-6 py-3">
        <div className="min-w-0">
          <Link
            href="/dashboard"
            className="block truncate text-sm font-semibold focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            {orgName}
          </Link>
          <p className="text-xs text-muted-foreground">{roleLabel}</p>
        </div>

        <nav aria-label="Dashboard" className="flex-1">
          <ul className="flex flex-wrap items-center gap-1">
            {items.map((item) => {
              const active =
                item.href === "/dashboard"
                  ? pathname === "/dashboard" || pathname.startsWith("/dashboard/events")
                  : pathname.startsWith(item.href);
              const Icon = item.icon;
              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none",
                      // Weight and an underline carry the active state alongside colour, so it
                      // survives a monochrome display and a colour-blind reader.
                      active
                        ? "bg-muted text-foreground underline decoration-2 underline-offset-4"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground"
                    )}
                  >
                    <Icon aria-hidden="true" className="size-4" />
                    {item.label}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>

        {accountSlot ? <div className="ml-auto">{accountSlot}</div> : null}
      </div>
    </header>
  );
}
