"use client";

import { useEffect } from "react";

/**
 * Unsaved-changes guard for the event forms.
 *
 * Next 16's App Router has no router events, so there is no hook that says "a navigation is about
 * to start". Two things stand in for it while a form is dirty:
 *
 *   - `beforeunload` — tab close, reload, typing a URL, a hard link. The browser shows its own
 *     generic prompt; the message text is ignored by every current browser.
 *   - a **capture-phase** document click listener that `confirm()`s before a same-origin anchor
 *     (a Next `<Link>` renders one) is followed. Capture phase, so it runs before Next's own
 *     handler and `stopPropagation()` keeps the client navigation from starting at all.
 *
 * Programmatic navigation (`router.push` after a successful create) is **not** intercepted — it
 * is not a click — which is exactly what lets a submit land without a prompt. Callers also pass
 * `dirty = false` while a submit is in flight.
 */

export const UNSAVED_MESSAGE = "You have unsaved changes. Leave this page and discard them?";

export type ClickLike = {
  defaultPrevented: boolean;
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
};

export type AnchorLike = {
  href: string;
  target: string | null;
  /** True when the `download` attribute is present. */
  download: boolean;
};

/**
 * Should this click be put in front of a "discard changes?" confirm?
 *
 * Yes only for a plain primary-button click on an anchor that leaves the current page within this
 * origin. Modified clicks (new tab / window), `target=_blank`, downloads, hash-only moves on the
 * same page, non-http(s) schemes (`mailto:`) and other origins (a full unload, so `beforeunload`
 * already covers it) are all left alone.
 */
export function shouldInterceptClick(
  click: ClickLike,
  anchor: AnchorLike,
  current: { origin: string; pathname: string; search: string },
): boolean {
  if (click.defaultPrevented) return false;
  if (click.button !== 0) return false;
  if (click.metaKey || click.ctrlKey || click.shiftKey || click.altKey) return false;
  if (anchor.download) return false;
  if (anchor.target && anchor.target !== "_self") return false;

  let url: URL;
  try {
    url = new URL(anchor.href, current.origin + current.pathname + current.search);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.origin !== current.origin) return false;
  // Same page, only the fragment differs (or nothing differs): no navigation away.
  if (url.pathname === current.pathname && url.search === current.search) return false;
  return true;
}

export function useUnsavedChangesGuard(dirty: boolean, message: string = UNSAVED_MESSAGE) {
  useEffect(() => {
    if (!dirty) return;

    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // Legacy browsers need a truthy returnValue to show the prompt.
      e.returnValue = "";
    };

    const onClick = (e: MouseEvent) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      const a = target.closest("a[href]");
      if (!(a instanceof HTMLAnchorElement)) return;
      const go = shouldInterceptClick(
        e,
        { href: a.href, target: a.getAttribute("target"), download: a.hasAttribute("download") },
        {
          origin: window.location.origin,
          pathname: window.location.pathname,
          search: window.location.search,
        },
      );
      if (!go) return;
      if (!window.confirm(message)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };

    window.addEventListener("beforeunload", onBeforeUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [dirty, message]);
}
