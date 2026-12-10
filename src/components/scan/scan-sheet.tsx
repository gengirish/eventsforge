"use client";

import { useEffect, useRef } from "react";

/**
 * How many scanner sheets are open right now. The camera keeps decoding under a sheet, and a
 * sighting there used to check somebody in with the card hidden behind the sheet — unseen,
 * unannounced (Radix hides everything outside the dialog from assistive tech). The QR handler
 * asks this rather than each sheet's owner lifting its state up.
 */
let openSheets = 0;
export function scanSheetOpen(): boolean {
  return openSheets > 0;
}
import { Dialog as DialogPrimitive } from "radix-ui";
import { X } from "lucide-react";

/**
 * A bottom sheet for the door scanner — sync status, scan history, and (Phase 4) the order picker.
 *
 * Radix Dialog underneath, so focus is trapped, Esc closes it, the page behind is inert and the
 * title is the dialog's accessible name. Anchored to the bottom edge because that is where a
 * thumb already is on a phone held in one hand, and padded by the safe-area inset so its last
 * button never sits under the home indicator.
 */
export function ScanSheet({
  open,
  onOpenChange,
  title,
  description,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  /*
   * Focus goes back where it came from when the sheet closes. Radix returns it to a
   * `Dialog.Trigger`, and none of these sheets has one (each is opened by state — a scan, a card
   * button, the chip), so without this the focus fell to <body> and a keyboard user had to start
   * from the top of the page. Captured as the sheet opens, before Radix moves focus inside.
   */
  const returnTo = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) return;
    openSheets += 1;
    return () => {
      openSheets -= 1;
    };
  }, [open]);
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/60" />
        <DialogPrimitive.Content
          className="fixed inset-x-0 bottom-0 z-50 max-h-[85dvh] overflow-y-auto rounded-t-[20px] border-t border-scan-line bg-scan-surface px-4 pt-3 text-scan-ink shadow-2xl [padding-bottom:max(1rem,env(safe-area-inset-bottom))] focus:outline-none"
          {...(description ? {} : { "aria-describedby": undefined })}
          onOpenAutoFocus={() => {
            const active = document.activeElement;
            returnTo.current = active instanceof HTMLElement && active !== document.body ? active : null;
          }}
          onCloseAutoFocus={(e) => {
            const el = returnTo.current;
            returnTo.current = null;
            if (el?.isConnected) {
              e.preventDefault();
              el.focus({ preventScroll: true });
            }
          }}
        >
          <div aria-hidden="true" className="mx-auto mb-3 h-1.5 w-10 rounded-full bg-scan-line" />
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <DialogPrimitive.Title className="text-lg font-bold">{title}</DialogPrimitive.Title>
              {description ? (
                <DialogPrimitive.Description className="mt-0.5 text-[13px] text-scan-muted">
                  {description}
                </DialogPrimitive.Description>
              ) : null}
            </div>
            <DialogPrimitive.Close
              className="-mr-2 -mt-1 flex size-11 shrink-0 items-center justify-center rounded-full text-scan-muted hover:text-scan-ink focus-visible:outline-2 focus-visible:outline-scan-accent"
              aria-label="Close"
            >
              <X aria-hidden="true" className="size-5" />
            </DialogPrimitive.Close>
          </div>
          <div className="mt-3">{children}</div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
