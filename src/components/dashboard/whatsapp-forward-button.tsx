"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, MessageCircle, Share2 } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { Button } from "@/components/ui/button";
import type { OrderWhatsappForwardDto } from "@/app/api/_dto";
import type { ForwardTarget, MessageKind } from "@/lib/whatsapp-forward";

/**
 * "Forward it myself" — the manual WhatsApp rail, from the organizer's side.
 *
 * Sits next to `WhatsappButton`, which sends from the platform's number through the hub and needs a
 * key, an opt-in row and an approved template. This one needs none of that, because it does not
 * send: it fetches `GET /api/orders/[id]/whatsapp-forward`, gets a finished `wa.me` link, and
 * reveals it for the organizer to open in their own WhatsApp and press send.
 *
 * ── Three kinds, one component ────────────────────────────────────────────────
 *
 * `kind` (default `"ticket"`) picks which message the route builds and threads straight onto the
 * query string — see `route.ts` for what each one requires and why the default keeps every
 * pre-existing call site (`DeliveryPanel`, unchanged) requesting the exact same URL it always did.
 * `"payment-received"` and `"claim-rejected"` are order-level: always at most one target, always
 * the buyer, never a ticket code, because `buildOrderStatusForward()` never splits by holder — see
 * that function for why. The rendering below already handles "one target" as its own case, so
 * nothing here special-cases the two new kinds beyond the label on the closed button.
 *
 * ── Why it reveals links instead of jumping straight to WhatsApp ─────────────
 *
 * Two reasons, and the first is mechanical: `window.open()` after an `await` has lost its user
 * gesture, so Safari and Firefox block it. Opening a blank tab first and pointing it at the link
 * afterwards is the usual dodge, and it costs a flash of `about:blank` plus a tab to clean up when
 * the fetch fails.
 *
 * The second is the panel's own posture — state before action. An order can need **more than one
 * message**: a transferred ticket belongs to its new holder and its link must not travel in the
 * buyer's chat (`buildOrderForwards()`). Showing who each message is addressed to, and which ticket
 * codes are in it, is the difference between forwarding a ticket and forwarding somebody else's
 * credential. There is nothing to guess at here — the server did the splitting and this renders it
 * verbatim, the same contract `ResendButton` and `WhatsappButton` follow for their recipient lists.
 *
 * The revealed links are plain anchors, so the click that reaches WhatsApp *is* a user gesture, and
 * a long-press or middle-click behaves the way every other link does.
 */

const KIND_LABEL: Record<MessageKind, string> = {
  ticket: "Forward myself",
  "payment-received": "WhatsApp: claim received",
  "claim-rejected": "Tell them it didn't match",
};

export function WhatsappForwardButton({
  orderId,
  size = "sm",
  kind = "ticket",
}: {
  orderId: string;
  size?: "sm" | "default";
  kind?: MessageKind;
}) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [targets, setTargets] = useState<ForwardTarget[] | null>(null);

  async function prepare() {
    if (loading) return;
    setLoading(true);
    // Omitted for `"ticket"` rather than appended as `?kind=ticket`, so the request this button has
    // always made is byte-identical to what it made before `kind` existed.
    const qs = kind === "ticket" ? "" : `?kind=${kind}`;
    const res = await api.get<OrderWhatsappForwardDto>(
      `/api/orders/${orderId}/whatsapp-forward${qs}`
    );
    setLoading(false);

    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard/orders");
        return;
      }
      // 400 / 409 / 502 each carry a sentence an organizer can act on, shown verbatim.
      toast.error(res.error);
      return;
    }
    setTargets(res.data.targets);
  }

  if (targets === null) {
    return (
      <Button
        type="button"
        variant="outline"
        size={size}
        onClick={() => void prepare()}
        disabled={loading}
        aria-busy={loading}
      >
        {loading ? (
          <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
        ) : (
          <Share2 aria-hidden="true" className="size-3.5" />
        )}
        {KIND_LABEL[kind]}
      </Button>
    );
  }

  // The route refuses an order with nothing to say outright, so this is defensive rather than
  // expected.
  if (targets.length === 0) {
    return <p className="text-xs text-[var(--ink-muted)]">Nothing to forward for this order.</p>;
  }

  return (
    <div className="w-full space-y-2 rounded-[var(--radius-base)] border border-[var(--line)] bg-[var(--surface-sunk)] p-3 whitespace-normal">
      <p className="text-xs text-[var(--ink-muted)]">
        {targets.length === 1
          ? "Opens your WhatsApp with the message written. You pick the chat and press send."
          : `This order needs ${targets.length} separate messages — a ticket that changed hands goes to its new holder, not to the buyer.`}
      </p>
      <ul className="space-y-2">
        {targets.map((target) => (
          <li key={`${target.name}-${target.ticketCodes.join("-")}`} className="flex flex-wrap items-center gap-2">
            <Button asChild variant="outline" size="sm">
              <a href={target.href} target="_blank" rel="noopener noreferrer">
                <MessageCircle aria-hidden="true" className="size-3.5" />
                {target.phone ?? "Pick a chat"}
              </a>
            </Button>
            <span className="text-xs text-[var(--ink-muted)]">
              {target.name}
              {target.isBuyer ? null : " · new holder"}
              {target.ticketCodes.length > 0 ? ` · ${target.ticketCodes.join(", ")}` : null}
              {/*
                A holder with no number on file is ordinary — a phone is optional at checkout and a
                hand-over never collects one. Said plainly, because the button for it opens
                WhatsApp's contact picker rather than a chat, and an organizer who expected a chat
                would otherwise think it failed.
              */}
              {target.phone ? null : " · no number on file"}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
