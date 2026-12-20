/**
 * The body of `/llms.txt` — a markdown index for LLM-based answer engines (llmstxt.org).
 *
 * Pure: no database, no env, no clock. The route passes `siteUrl()` in, so the file always
 * answers and builds in CI with no secrets.
 *
 * The help listing is generated from `src/lib/help/registry.ts`, never hand-written — the
 * registry is the single source of truth for `/help/…` URLs. The same content rules as the help
 * articles apply to this prose (CLAUDE.md "Conventions"): no platform-fee or GST rate, nothing
 * on the "Not built at all" list, no `/api/admin/*`, and WhatsApp means the manual forward only.
 * Private surfaces (`/t/`, `/receipt/`, `/refund/`, `/transfer/`, `/scan`, `/dashboard`, `/admin`, `/api`)
 * are never listed — they are disallowed in `robots.ts`.
 */

import {
  HELP_ROOT,
  HELP_SECTIONS,
  articlesInSection,
  helpHref,
  helpSectionHref,
} from "@/lib/help/registry";

const SUMMARY =
  "EventsForge is an event ticketing and registration platform for event organizers in India. " +
  "Organizers publish an event, sell tickets through Razorpay or straight to their own UPI ID, " +
  "collect custom registration details, and check attendees in at the door with an " +
  "offline-capable scanner app. Attendees need no account: a ticket is a QR code delivered by " +
  "email and opened from a link.";

const ABOUT =
  "Organizers get QR tickets emailed to buyers, order and attendee lists with CSV export, " +
  "refunds, and ticket transfers between attendees. The help centre below documents each of " +
  "these.";

function link(title: string, url: string, description: string): string {
  return `- [${title}](${url}): ${description}`;
}

export function buildLlmsTxt(siteUrl: string): string {
  const base = siteUrl.replace(/\/+$/, "");
  const lines: string[] = [];

  lines.push("# EventsForge", "", `> ${SUMMARY}`, "", ABOUT, "");

  lines.push(
    "## Key pages",
    "",
    link("EventsForge home", `${base}/`, "What EventsForge does for organizers, and any public events currently on sale."),
    link("Help centre", `${base}${HELP_ROOT}`, "Guides for organizers, attendees and door staff."),
    ""
  );

  for (const section of HELP_SECTIONS) {
    lines.push(`## Help: ${section.label}`, "", section.description, "");
    lines.push(
      link(
        `Help: ${section.label}`,
        `${base}${helpSectionHref(section.id)}`,
        "Index of every article in this section."
      )
    );
    for (const a of articlesInSection(section.id)) {
      lines.push(link(a.title, `${base}${helpHref(a.id)}`, a.description));
    }
    lines.push("");
  }

  lines.push("## Optional", "", link("Sitemap", `${base}/sitemap.xml`, "Every public page, for crawlers."), "");

  return lines.join("\n");
}
