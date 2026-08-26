"use client";

import { useEffect } from "react";

/**
 * The last-resort boundary — a throw inside `src/app/layout.tsx` itself, which `error.tsx`
 * sits below and therefore cannot catch.
 *
 * Next replaces the whole document when this renders, so it must supply its own `<html>` and
 * `<body>`. That also means the fonts and `globals.css` the root layout wires up are gone, so
 * the styling here is inline and the palette is hardcoded rather than read from
 * `var(--canvas)` / `var(--ink)`: a token that resolves to nothing renders black on black, and
 * an error page nobody can read is worse than no error page.
 *
 * The root layout does no data fetching today, so this should never fire. It costs a few
 * hundred bytes and removes the one path that still ends at Next's built-in 500.
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[global]", error);
  }, [error]);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100dvh",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: "1rem",
          padding: "2rem",
          textAlign: "center",
          background: "#0a0b1e",
          color: "#e5e7eb",
          fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, sans-serif",
        }}
      >
        <h1 style={{ margin: 0, fontSize: "1.5rem" }}>EventsForge is temporarily unavailable</h1>
        <p style={{ margin: 0, color: "#a8b0c0", maxWidth: "36rem" }}>
          Something on our side went wrong. Your tickets and orders are safe. Please try again in
          a moment.
        </p>
        <button
          type="button"
          onClick={reset}
          style={{
            marginTop: "0.5rem",
            padding: "0.6rem 1.25rem",
            borderRadius: "999px",
            border: "1px solid #a8b0c0",
            background: "transparent",
            color: "#e5e7eb",
            font: "inherit",
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          Try again
        </button>
        {error.digest ? (
          <p style={{ margin: 0, color: "#a8b0c0", fontSize: "0.875rem" }}>
            Reference {error.digest}
          </p>
        ) : null}
      </body>
    </html>
  );
}
