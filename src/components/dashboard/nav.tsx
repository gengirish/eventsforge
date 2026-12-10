"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { CalendarDays, CircleHelp, MessageCircle, Receipt, ScanLine, Settings, Wallet } from "lucide-react";
import { ThemeSwitcher } from "@/components/theme-switcher";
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
  // MANAGER+ like Orders; a SCANNER who opens it gets the page's no-access panel (UX, not security).
  { href: "/dashboard/notifications", label: "WhatsApp", icon: MessageCircle },
  /*
   * Not `ownerOnly`, and deliberately not below MANAGER either — a SCANNER account is exactly
   * who needs the door, and `/dashboard/scan` is the one page in here written for them.
   *
   * It exists as a top-level tab because the scanner was otherwise reachable only by someone who
   * already knew an event id: `/scan` asks for one and nothing in the product offered it, so the
   * address lived three navigations deep on the event's Door PIN card. A capability with no
   * entry point is a capability nobody has.
   */
  { href: "/dashboard/scan", label: "Scan", icon: ScanLine },
  { href: "/dashboard/billing", label: "Billing", icon: Wallet, ownerOnly: true },
  { href: "/dashboard/settings", label: "Settings", icon: Settings, ownerOnly: true },
  /*
   * Not `ownerOnly` — a scanner-role account reading how the door works is exactly who this is
   * for. It points at the organizer track's index rather than the hub, because anyone reaching
   * it from in here is already an organizer.
   */
  { href: "/help/organizers", label: "Help", icon: CircleHelp },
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
    // The dashboard is an app shell, so surface separation is a background step, not a hero
    // treatment (DESIGN.md §7.8): `surface` header against the `canvas` body, plus the 3px
    // ink rule that ties it to the public chrome.
    <header className="border-b border-[var(--line)] bg-[var(--surface)]">
      <div className="mx-auto flex max-w-[1440px] flex-wrap items-center gap-x-6 gap-y-3 px-5 py-3 sm:px-8">
        <div className="min-w-0">
          <Link
            href="/dashboard"
            className="block truncate font-[family-name:var(--font-display)] text-base font-bold tracking-[-0.02em] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
          >
            {orgName}
          </Link>
          <p className="label-caps mt-0.5 text-[var(--ink-faint)]">{roleLabel}</p>
        </div>

        {/*
          Scrolls rather than wraps below `lg`. A wrapping nav pushes the content down by a
          whole row on a phone and the amount it pushes changes per page, so the page header
          never lands in the same place twice. `scroll-snap` keeps tabs aligned when it does
          scroll, and `-mx` + `px` lets the strip bleed to the screen edge without the first
          item hugging it.
        */}
        <nav aria-label="Dashboard" className="-mx-5 min-w-0 flex-1 sm:mx-0">
          <ul className="flex snap-x items-center gap-1 overflow-x-auto px-5 [scrollbar-width:none] sm:px-0 [&::-webkit-scrollbar]:hidden">
            {items.map((item) => {
              const active =
                item.href === "/dashboard"
                  ? pathname === "/dashboard" || pathname.startsWith("/dashboard/events")
                  : pathname.startsWith(item.href);
              const Icon = item.icon;
              return (
                <li key={item.href} className="snap-start">
                  <Link
                    href={item.href}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "inline-flex min-h-11 items-center gap-2 rounded-[var(--radius-base)] px-3 text-sm font-semibold whitespace-nowrap transition-colors duration-[var(--dur)] ease-[var(--ease)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none",
                      // Weight and a solid fill carry the active state alongside colour, so it
                      // survives a monochrome display and a colour-blind reader.
                      active
                        ? "grad-primary text-white shadow-[0_1px_2px_oklch(0_0_0/40%)]"
                        : "text-[var(--ink-muted)] hover:bg-[var(--surface-raised)] hover:text-[var(--ink)]"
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

        <div className="ml-auto flex items-center gap-3">
          <ThemeSwitcher />
          {accountSlot}
        </div>
      </div>
    </header>
  );
}
