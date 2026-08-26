"use client";

import { useEffect, useRef, type RefObject } from "react";

/**
 * Move focus to a form's error message when it appears.
 *
 * **`role="alert"` announces; it does not deliver anyone.** A screen reader hears the sentence
 * and is then left wherever the submit button was, with the thing the sentence referred to
 * somewhere else on the page. A sighted keyboard user gets no announcement at all — on the long
 * forms here (`org-form`, `event-form`, the composer, checkout) the banner can render a full
 * screen above the button that was just pressed, so the only signal that anything happened is a
 * spinner that stopped. Focusing the container fixes both: it scrolls the message into view and
 * it puts the next Tab back inside the form.
 *
 * `tabIndex={-1}` on the target is required, and is what keeps this free for everyone who never
 * hits an error: the element becomes focusable programmatically without joining the tab order.
 *
 * **Focus moves only when the message changes.** A form re-renders constantly while an error is
 * on screen — the reader is correcting the field, which is precisely what should happen next —
 * and refocusing on every render would pull the caret out of the input mid-keystroke.
 *
 * Clearing the message re-arms it, so the same request failing twice in a row still moves focus
 * the second time. A retry that lands on the identical 409 is a new event to the reader even
 * though the string is unchanged.
 *
 * @param ref     the element rendered only while `message` is set, carrying `tabIndex={-1}`
 * @param message the current error, or null
 */
export function useErrorFocus(
  ref: RefObject<HTMLElement | null>,
  message: string | null | undefined
) {
  const announced = useRef<string | null>(null);

  useEffect(() => {
    if (!message) {
      announced.current = null;
      return;
    }
    if (announced.current === message) return;
    announced.current = message;
    ref.current?.focus();
  }, [ref, message]);
}
