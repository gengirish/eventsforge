"use client";

import { useEffect } from "react";

/**
 * Registers the service worker.
 *
 * Mounted once in the root layout. Renders nothing — it exists because a service worker has to
 * be registered from a client component and there is no other reason for the root layout to be
 * one.
 *
 * **Registered on `load`, not on mount.** Registration competes with the page's own requests
 * for the network, and the first paint matters more than the second visit's offline support —
 * particularly on the mid-range Android this product is mostly opened on.
 *
 * Guarded rather than assumed: `serviceWorker` is absent in some in-app browsers and on
 * `http://` origins other than localhost, and a missing guard there is a console error on
 * every page load for a feature that was never going to work.
 */
export function PwaRegister() {
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!("serviceWorker" in navigator)) return;
    // Nothing about the service worker is useful in development, and a stale cached shell is
    // an actively confusing thing to debug against.
    if (process.env.NODE_ENV !== "production") return;

    const register = () => {
      navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch((err) => {
        // Not fatal — the app works without it, just online-only.
        console.warn("[pwa] service worker registration failed", err);
      });
    };

    if (document.readyState === "complete") register();
    else window.addEventListener("load", register, { once: true });

    return () => window.removeEventListener("load", register);
  }, []);

  return null;
}
