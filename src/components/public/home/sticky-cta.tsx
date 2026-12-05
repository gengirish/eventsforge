"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { PRIMARY_CTA } from "@/lib/constants";

/**
 * Phone-only sticky bottom CTA for the homepage.
 *
 * Shown only while **no other organizer CTA and no footer is on screen** and the hero CTA has
 * been scrolled past. So there is never more than one primary button in view, and the bar
 * never sits over the footer's links (it slides away as the footer arrives). The homepage has
 * no form fields for it to cover.
 *
 * Watched elements carry `data-home-cta`; the footer is the page's `<footer>`. When hidden the
 * bar is `invisible` + `inert`, so it is neither seen, tabbed to, nor read out.
 * 44px+ touch target (h-12) and `env(safe-area-inset-bottom)` padding for home-indicator phones.
 */
export function StickyCta() {
  const [show, setShow] = useState(false);

  useEffect(() => {
    const watched = [...document.querySelectorAll<HTMLElement>("[data-home-cta], footer")];
    const hero = document.querySelector<HTMLElement>("[data-home-cta='hero']");
    if (!hero || watched.length === 0) return;
    const inView = new Map<Element, boolean>();
    const update = () => {
      const anyVisible = [...inView.values()].some(Boolean);
      const pastHero = hero.getBoundingClientRect().bottom < 0;
      setShow(pastHero && !anyVisible);
    };
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) inView.set(e.target, e.isIntersecting);
      update();
    });
    watched.forEach((el) => io.observe(el));
    window.addEventListener("scroll", update, { passive: true });
    return () => {
      io.disconnect();
      window.removeEventListener("scroll", update);
    };
  }, []);

  return (
    <div
      inert={!show}
      aria-hidden={!show}
      className={`fixed inset-x-0 bottom-0 z-40 border-t border-[var(--line-strong)] bg-[var(--canvas)]/95 px-4 pt-3 backdrop-blur-sm transition-[transform,opacity] duration-[var(--dur)] ease-[var(--ease)] [padding-bottom:max(0.75rem,env(safe-area-inset-bottom))] sm:hidden ${
        show ? "visible translate-y-0 opacity-100" : "invisible translate-y-full opacity-0"
      }`}
    >
      <Button asChild variant="default" size="lg" className="h-12 w-full">
        <Link href={PRIMARY_CTA.href}>{PRIMARY_CTA.label}</Link>
      </Button>
    </div>
  );
}
