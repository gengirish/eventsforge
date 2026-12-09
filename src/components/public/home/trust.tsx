import { SPLIT_ROWS, SplitSection } from "@/components/public/home/split-section";
import { TodoSlot } from "@/components/public/home/todo-slot";
import { HOME_PENDING, HOME_TRUST } from "@/lib/constants";

/**
 * Trust: real facts only (`HOME_TRUST`, each with its source in constants.ts).
 *
 * The support contact, GST/invoice line and an organizer quote are not in the repo. Each is
 * a `HOME_PENDING` value: filled in, it renders; left `null`, a `TodoSlot` marks the hole in
 * development and production renders nothing at all. No logo wall, no counts.
 */
export function Trust() {
  const { supportContact, gstInvoices, organizerQuote } = HOME_PENDING;
  return (
    <SplitSection id="trust" title="Your event, your money, your rules.">
      <ul className={SPLIT_ROWS}>
        {HOME_TRUST.map((t) => (
          <li key={t.title} className="py-6">
            <h3 className="text-lg leading-snug">{t.title}</h3>
            <p className="mt-2 max-w-[60ch] text-[var(--ink-muted)]">{t.body}</p>
          </li>
        ))}
      </ul>

      <div className="mt-6 space-y-3 text-sm text-[var(--ink-muted)] empty:hidden">
        {organizerQuote ? (
          <figure className="max-w-[60ch]">
            <blockquote className="text-lg text-[var(--ink)]">&ldquo;{organizerQuote.quote}&rdquo;</blockquote>
            <figcaption className="mt-2">
              {organizerQuote.name}, {organizerQuote.event}
            </figcaption>
          </figure>
        ) : (
          <TodoSlot need="an organizer quote with approved attribution (HOME_PENDING.organizerQuote)" />
        )}
        {gstInvoices ? <p>{gstInvoices}</p> : <TodoSlot need="GST / invoice handling (HOME_PENDING.gstInvoices)" />}
        {supportContact ? (
          <p>
            Questions before you start?{" "}
            {supportContact.includes("@") ? (
              <a href={`mailto:${supportContact}`} className="text-[var(--ink)] underline underline-offset-4">
                {supportContact}
              </a>
            ) : (
              <span className="text-[var(--ink)]">{supportContact}</span>
            )}
          </p>
        ) : (
          <TodoSlot need="a support email or WhatsApp number (HOME_PENDING.supportContact)" />
        )}
      </div>
    </SplitSection>
  );
}
