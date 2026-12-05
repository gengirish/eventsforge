import { HOME_PENDING, HOME_TRUST } from "@/lib/constants";
import { TodoSlot } from "@/components/public/home/todo-slot";

/**
 * Trust strip — real facts only (`HOME_TRUST`, each with its source in constants.ts).
 *
 * The support contact, GST/invoice line and an organizer quote are not in the repo. Each is
 * a `HOME_PENDING` value: filled in, it renders; left `null`, a `TodoSlot` marks the hole in
 * development and production renders nothing at all. No logo wall, no counts.
 */
export function Trust() {
  const { supportContact, gstInvoices, organizerQuote } = HOME_PENDING;
  return (
    <section aria-labelledby="trust" className="space-y-8">
      <div className="max-w-[60ch] space-y-3">
        <p className="label-caps text-[var(--ink-muted)]">Money and trust</p>
        <h2 id="trust" className="text-[clamp(1.6rem,4vw,2.1rem)] leading-tight tracking-[-0.02em] text-balance">
          Your event, your money, your rules.
        </h2>
      </div>

      <ul className="grid gap-6 md:grid-cols-3">
        {HOME_TRUST.map((t) => (
          <li key={t.title} className="border-l-2 border-[var(--violet-glow)] pl-4">
            <h3 className="text-lg leading-snug">{t.title}</h3>
            <p className="mt-2 text-[var(--ink-muted)]">{t.body}</p>
          </li>
        ))}
      </ul>

      {organizerQuote ? (
        <figure className="max-w-[60ch] border-l-2 border-[var(--forge)] pl-4">
          <blockquote className="text-lg">&ldquo;{organizerQuote.quote}&rdquo;</blockquote>
          <figcaption className="mt-2 text-sm text-[var(--ink-muted)]">
            {organizerQuote.name}, {organizerQuote.event}
          </figcaption>
        </figure>
      ) : (
        <TodoSlot need="an organizer quote with approved attribution (HOME_PENDING.organizerQuote)" />
      )}

      <div className="space-y-2 text-sm text-[var(--ink-muted)]">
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
    </section>
  );
}
