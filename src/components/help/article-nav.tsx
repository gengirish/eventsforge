import Link from "next/link";
import { ArrowLeft, ArrowRight } from "lucide-react";

import {
  helpHref,
  helpNeighbours,
  type HelpArticle,
  type HelpArticleId,
} from "@/lib/help/registry";

/**
 * Previous / next **within a section**, never across one.
 *
 * Walking off the end of "For organizers" into "For attendees" would silently change who the
 * reader is assumed to be — the exact thing the three-track split exists to prevent. So the
 * last article in a section simply has no "next", and the space it would occupy is left empty
 * rather than filled with a link somewhere else.
 */
export function HelpArticleNav({ id }: { id: HelpArticleId }) {
  const { prev, next } = helpNeighbours(id);
  if (!prev && !next) return null;

  return (
    <nav
      aria-label="Article"
      className="mt-12 grid gap-3 border-t border-[var(--line)] pt-6 sm:grid-cols-2"
    >
      {prev ? <NeighbourLink article={prev} direction="prev" /> : <span />}
      {next ? <NeighbourLink article={next} direction="next" /> : null}
    </nav>
  );
}

function NeighbourLink({
  article,
  direction,
}: {
  article: HelpArticle;
  direction: "prev" | "next";
}) {
  const isNext = direction === "next";
  const Icon = isNext ? ArrowRight : ArrowLeft;

  return (
    <Link
      href={helpHref(article.id)}
      className={`lift flex min-h-11 flex-col gap-1 rounded-[var(--radius-base)] border border-[var(--line)] bg-[var(--surface)] px-4 py-3 focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none ${
        isNext ? "sm:col-start-2 sm:text-right" : ""
      }`}
    >
      <span
        className={`label-caps flex items-center gap-1.5 text-[var(--ink-faint)] ${
          isNext ? "sm:justify-end" : ""
        }`}
      >
        {!isNext ? <Icon aria-hidden="true" className="size-3" /> : null}
        {isNext ? "Next" : "Previous"}
        {isNext ? <Icon aria-hidden="true" className="size-3" /> : null}
      </span>
      <span className="text-sm font-semibold text-[var(--ink)]">{article.title}</span>
    </Link>
  );
}
