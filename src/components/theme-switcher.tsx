"use client";

import { useSyncExternalStore } from "react";
import { useTheme } from "next-themes";
import { Monitor, Moon, Sun, SunMoon } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Light / Dark / Match device — DESIGN.md §2.1.
 *
 * Three toggle buttons (`aria-pressed`) in a labelled group rather than a dropdown: one click
 * instead of two, nothing to portal, and each state is visible before it is chosen. Icon-only
 * with an `aria-label` and a `title`; 36px, the dense-toolbar size DESIGN.md §4 allows.
 *
 * **Nothing is pressed until hydration.** The server cannot know what is in localStorage, so it
 * renders all three unpressed and the client fills in the real choice. Reading the theme during
 * the server render would be a hydration mismatch for every visitor not on the default.
 * `useSyncExternalStore` rather than a mounted flag set in an effect, which the React compiler
 * lint rejects.
 */

const OPTIONS = [
  { value: "light", label: "Light theme", icon: Sun },
  { value: "dark", label: "Dark theme", icon: Moon },
  { value: "system", label: "Match device theme", icon: Monitor },
] as const;

const noopSubscribe = () => () => {};

function useHydrated(): boolean {
  return useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false
  );
}

export function ThemeSwitcher({ className }: { className?: string }) {
  const { theme, setTheme } = useTheme();
  const hydrated = useHydrated();
  const current = hydrated ? theme : undefined;

  return (
    <div
      role="group"
      aria-label="Colour theme"
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 rounded-[var(--radius-pill)] border border-[var(--line)] bg-[var(--surface-sunk)] p-0.5",
        className
      )}
    >
      {OPTIONS.map(({ value, label, icon: Icon }) => {
        const pressed = current === value;
        return (
          <button
            key={value}
            type="button"
            aria-label={label}
            aria-pressed={pressed}
            title={label}
            onClick={() => setTheme(value)}
            className={cn(
              "inline-flex size-9 items-center justify-center rounded-[var(--radius-pill)] [touch-action:manipulation] transition-colors duration-[var(--dur)] ease-[var(--ease)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none",
              // A raised fill carries the pressed state alongside colour, so it survives a
              // monochrome display and a colour-blind reader.
              pressed
                ? "bg-[var(--surface)] text-[var(--ink)] shadow-[var(--shadow-raised)]"
                : "text-[var(--ink-muted)] hover:text-[var(--ink)]"
            )}
          >
            <Icon aria-hidden="true" className="size-4" />
          </button>
        );
      })}
    </div>
  );
}

/**
 * The compact form for the public header: one icon button that cycles
 * Dark → Light → Match device → Dark.
 *
 * The header has room for one more small control, not for `ThemeSwitcher`'s three: on a phone
 * it already carries the wordmark, "Got a ticket?" or "Sign in", and the organizer CTA. The
 * footer keeps the three-button group as the labelled, every-state-visible form.
 *
 * A cycle rather than a menu: one click, nothing to portal or trap focus in, and three states
 * are few enough to step through. The icon shows the **current** choice, and the label names
 * both the current choice and the next, so a screen reader user knows what a press will do.
 *
 * Before hydration it renders a neutral sun-and-moon with a generic label, for the same reason
 * `ThemeSwitcher` renders nothing pressed: the server cannot read localStorage.
 *
 * 44px, matching the header's other links (`min-h-11`), with no border or fill so it reads as
 * a quiet header control rather than a button competing with the CTA.
 */
const CYCLE = [
  { value: "dark", label: "Dark", icon: Moon },
  { value: "light", label: "Light", icon: Sun },
  { value: "system", label: "Match device", icon: Monitor },
] as const;

export function ThemeToggle({ className }: { className?: string }) {
  const { theme, setTheme } = useTheme();
  const hydrated = useHydrated();

  // An unknown stored value (or none) reads as the default, dark.
  const index = hydrated ? Math.max(0, CYCLE.findIndex((o) => o.value === theme)) : -1;
  const current = index >= 0 ? CYCLE[index] : null;
  const next = current ? CYCLE[(index + 1) % CYCLE.length] : null;

  const label =
    current && next
      ? `Colour theme: ${current.label}. Switch to ${next.label}.`
      : "Colour theme";
  const Icon = current?.icon ?? SunMoon;

  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={!next}
      onClick={() => next && setTheme(next.value)}
      className={cn(
        "inline-flex size-11 shrink-0 items-center justify-center rounded-[var(--radius-pill)] text-[var(--ink-muted)] [touch-action:manipulation] transition-colors duration-[var(--dur)] ease-[var(--ease)] hover:bg-[var(--surface-sunk)] hover:text-[var(--ink)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none disabled:opacity-100",
        className
      )}
    >
      <Icon aria-hidden="true" className="size-5" />
    </button>
  );
}
