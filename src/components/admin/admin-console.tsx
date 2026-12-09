"use client";

import { useCallback, useEffect, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Button } from "@/components/ui/button";
import { FeesPanel } from "./fees-panel";
import { NotificationsPanel, type NotificationFilters } from "./notifications-panel";
import { WhatsAppSwitchPanel } from "./whatsapp-switch-panel";
import { OrgBrowser, type OrgFilters } from "./org-browser";
import { OrgPanel } from "./org-panel";
import { SettlementsPanel } from "./settlements-panel";

const TABS = [
  ["orgs", "Organizations"],
  ["fees", "Platform fee"],
  ["settlements", "Settlements"],
  ["whatsapp", "WhatsApp"],
] as const;
type Tab = (typeof TABS)[number][0];

/** Every query key a tab owns. A tab switch drops the others, so filters never leak across tabs. */
const TAB_KEYS: Record<Tab, string[]> = {
  orgs: ["q", "plan", "custom", "page", "org"],
  fees: [],
  settlements: [],
  whatsapp: ["state", "type", "orgSlug", "page"],
};

function int(v: string | null, fallback: number): number {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

/**
 * The /admin operator console. Who may use it is decided on the server — the page renders this
 * only for an allowlisted Clerk user, and every request it makes is re-checked by
 * `requireOperator()` — so nothing here is a control, only a view.
 *
 * Every view is a URL (`?tab=orgs&plan=FREE&org=<id>`), so a view survives a reload and can be
 * pasted to another operator.
 */
export function AdminConsole() {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const tab: Tab = (TABS.find(([id]) => id === sp.get("tab"))?.[0] ?? "orgs") as Tab;
  const orgId = tab === "orgs" ? sp.get("org") : null;
  const [reloadToken, setReloadToken] = useState(0);

  const navigate = useCallback(
    (changes: Record<string, string | number | null>, mode: "push" | "replace" = "replace") => {
      // Read the live URL, not the render's `sp`, so two changes in one tick compose.
      const next = new URLSearchParams(window.location.search);
      for (const [k, v] of Object.entries(changes)) {
        if (v === null || v === "" || (k === "page" && v === 1)) next.delete(k);
        else next.set(k, String(v));
      }
      const qs = next.toString();
      const url = qs ? `${pathname}?${qs}` : pathname;
      if (mode === "push") router.push(url, { scroll: false });
      else router.replace(url, { scroll: false });
    },
    [pathname, router]
  );

  function switchTab(next: Tab) {
    if (next === tab) return;
    const clear = Object.fromEntries(TAB_KEYS[tab].map((k) => [k, null]));
    navigate({ ...clear, tab: next === "orgs" ? null : next }, "push");
  }

  const openOrg = useCallback((id: string) => navigate({ tab: null, org: id, q: null, plan: null, custom: null, page: null, state: null, type: null, orgSlug: null }, "push"), [navigate]);
  const closeOrg = useCallback(() => navigate({ org: null }), [navigate]);

  // Esc closes the org panel.
  useEffect(() => {
    if (!orgId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) closeOrg();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [orgId, closeOrg]);

  const orgFilters: OrgFilters = {
    q: sp.get("q") ?? "",
    plan: sp.get("plan") ?? "",
    custom: sp.get("custom") ?? "",
    page: int(sp.get("page"), 1),
  };
  const notificationFilters: NotificationFilters = {
    state: sp.get("state") ?? "",
    type: sp.get("type") ?? "",
    orgSlug: sp.get("orgSlug") ?? "",
    page: int(sp.get("page"), 1),
  };
  const onOrgFilters = useCallback((f: Partial<OrgFilters>) => navigate(f), [navigate]);
  const onNotificationFilters = useCallback((f: Partial<NotificationFilters>) => navigate(f), [navigate]);

  return (
    <div className="space-y-6">
      <div role="tablist" aria-label="Operator views" className="flex flex-wrap gap-2">
        {TABS.map(([id, label]) => (
          <Button key={id} role="tab" aria-selected={tab === id} variant={tab === id ? "secondary" : "ghost"} size="sm" onClick={() => switchTab(id)}>
            {label}
          </Button>
        ))}
      </div>

      <div role="tabpanel">
        {tab === "orgs" ? (
          <div className={`grid gap-6 ${orgId ? "xl:grid-cols-[minmax(0,1fr)_minmax(0,30rem)]" : ""}`}>
            <OrgBrowser filters={orgFilters} onFilters={onOrgFilters} selected={orgId} onSelect={openOrg} reloadToken={reloadToken} />
            {orgId ? (
              <>
                {/* Below xl the panel is a sheet over the table. */}
                <div aria-hidden="true" className="fixed inset-0 z-30 bg-black/40 xl:hidden" onClick={closeOrg} />
                <div className="fixed inset-y-0 right-0 z-40 w-full max-w-lg overflow-y-auto xl:static xl:z-auto xl:max-w-none">
                  <OrgPanel key={orgId} orgId={orgId} onClose={closeOrg} onChanged={() => setReloadToken((t) => t + 1)} />
                </div>
              </>
            ) : null}
          </div>
        ) : null}
        {tab === "fees" ? <FeesPanel onOpenOrg={openOrg} /> : null}
        {tab === "settlements" ? <SettlementsPanel onOpenOrg={openOrg} /> : null}
        {tab === "whatsapp" ? (
          <div className="space-y-8">
            <WhatsAppSwitchPanel onOpenOrg={openOrg} />
            <NotificationsPanel filters={notificationFilters} onFilters={onNotificationFilters} />
          </div>
        ) : null}
      </div>
    </div>
  );
}
