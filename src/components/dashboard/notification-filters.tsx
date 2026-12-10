"use client";

import { useTransition } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  WHATSAPP_BADGE_LABEL,
  WHATSAPP_FILTER_STATES,
  WHATSAPP_TYPE_LABEL,
  WHATSAPP_TYPES,
} from "@/lib/whatsapp-status";

/**
 * Filters for `/dashboard/notifications`: status, message type, event.
 *
 * **The URL is the state**, as in `order-filters.tsx`: every control writes a query param and the
 * server component re-reads it, so filtering runs in Postgres over every message, a filtered view
 * is a link, and the back button behaves. Any filter change drops `page` — paging is a position
 * within a result set, and changing the set invalidates it.
 */

const ALL = "__all__";

export function NotificationFilters({ events }: { events: { id: string; title: string }[] }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [pending, startTransition] = useTransition();

  function push(next: URLSearchParams) {
    const query = next.toString();
    startTransition(() => {
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
    });
  }

  function setParam(key: string, value: string) {
    const next = new URLSearchParams(params.toString());
    if (value === ALL) next.delete(key);
    else next.set(key, value);
    next.delete("page");
    push(next);
  }

  const state = params.get("state") ?? ALL;
  const type = params.get("type") ?? ALL;
  const eventId = params.get("eventId") ?? ALL;
  const active = Boolean(params.get("state") || params.get("type") || params.get("eventId"));

  return (
    <div className="flex flex-wrap items-center gap-3">
      <Select value={state} onValueChange={(v) => setParam("state", v)}>
        <SelectTrigger className="w-full sm:w-[12rem]" aria-label="Filter by WhatsApp status">
          <SelectValue placeholder="Any status" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>Any status</SelectItem>
          {WHATSAPP_FILTER_STATES.map((s) => (
            <SelectItem key={s} value={s}>
              {WHATSAPP_BADGE_LABEL[s]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      <Select value={type} onValueChange={(v) => setParam("type", v)}>
        <SelectTrigger className="w-full sm:w-[13rem]" aria-label="Filter by message type">
          <SelectValue placeholder="Any message" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>Any message</SelectItem>
          {WHATSAPP_TYPES.map((t) => (
            <SelectItem key={t} value={t}>
              {WHATSAPP_TYPE_LABEL[t]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {events.length > 0 ? (
        <Select value={eventId} onValueChange={(v) => setParam("eventId", v)}>
          <SelectTrigger className="w-full sm:w-[15rem]" aria-label="Filter by event">
            <SelectValue placeholder="All events" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All events</SelectItem>
            {events.map((e) => (
              <SelectItem key={e.id} value={e.id}>
                {e.title}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}

      {pending ? (
        <Loader2 aria-hidden="true" className="size-4 animate-spin text-[var(--ink-faint)]" />
      ) : null}

      {active ? (
        <Button type="button" variant="ghost" size="sm" onClick={() => push(new URLSearchParams())}>
          <X aria-hidden="true" className="size-4" />
          Clear
        </Button>
      ) : null}
    </div>
  );
}
