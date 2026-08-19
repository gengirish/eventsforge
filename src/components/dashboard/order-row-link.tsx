"use client";

import { useRouter } from "next/navigation";
import { TableRow } from "@/components/ui/table";

/**
 * One row of `/dashboard/orders`, clickable anywhere that is not already a control.
 *
 * Four things this deliberately is *not*:
 *
 *   1. **Not the accessible link.** The order reference in the first cell is still a real
 *      `<a href>`, and it remains the only thing in the tab order — a `<tr>` given
 *      `role="link"` announces the whole row's text as its name, which for these rows is
 *      "SLUG-0001 Priya Sharma priya@… PAID 2 ₹1,000 …". Whole-row click is a pointer
 *      affordance layered on top of that link, not a replacement for it.
 *   2. **Not a swallower of the row's own controls.** The last cell carries Resend and
 *      WhatsApp buttons that send real email and real messages. A click anywhere inside an
 *      interactive element (or its label) is left alone, so a misaimed navigation can never
 *      turn into a send and a send can never turn into a navigation.
 *   3. **Not a hijacker of copy.** Buyer email and order reference are the two things an
 *      operator copies out of this table by dragging across them; a drag that ends in a
 *      navigation loses the selection before it can be copied. A non-empty selection therefore
 *      suppresses the navigation.
 *   4. **Not a downgrade of cmd/ctrl/middle-click.** Those open a new tab on a normal link and
 *      must keep doing so here, or the one habit that makes a list of a hundred orders workable
 *      — fan several out into tabs — quietly stops working.
 */
export function OrderRowLink({
  orderId,
  children,
}: {
  orderId: string;
  children: React.ReactNode;
}) {
  const router = useRouter();
  const href = `/dashboard/orders/${orderId}`;

  /** True when the event started inside something that handles its own clicks. */
  function fromControl(target: EventTarget | null): boolean {
    return (
      target instanceof Element &&
      target.closest("a, button, input, select, textarea, label, [role='button']") !== null
    );
  }

  function hasSelection(): boolean {
    return (window.getSelection()?.toString().length ?? 0) > 0;
  }

  return (
    <TableRow
      className="cursor-pointer"
      onClick={(event) => {
        if (fromControl(event.target) || hasSelection()) return;
        if (event.metaKey || event.ctrlKey || event.shiftKey) {
          window.open(href, "_blank", "noopener,noreferrer");
          return;
        }
        router.push(href);
      }}
      onAuxClick={(event) => {
        // Middle click — the other half of "open this in a tab".
        if (event.button !== 1 || fromControl(event.target)) return;
        event.preventDefault();
        window.open(href, "_blank", "noopener,noreferrer");
      }}
    >
      {children}
    </TableRow>
  );
}
