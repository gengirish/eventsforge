# Homepage QA tools (2026-12 redesign)

Kept with the deliverable. None of these touch production: every DB-writing tool refuses a
non-loopback `DATABASE_URL`.

| Tool | What it does |
|---|---|
| `check-step.sh <label>` | `npm run build` (retries a flaky Google Fonts fetch) → serve on :3200 → `shoot.mjs` |
| `serve.sh` | Serve the current production build on :3200 against the local DB (`E2E_BYPASS_CLERK=1` only so `/` renders with no Clerk key) |
| `shoot.mjs <base> <outDir> <label>` | Screenshots at 320/390/768/1280 (fold + full) and per-width checks: horizontal overflow, CLS, primary buttons in the first viewport, Sign in count, zero counter, empty state, "discovery release", two-word name, sample label |
| `sticky-check.mjs <base> [outDir]` | Scrolls the page at 320/390/768: sticky CTA visibility, touch-target height, overlap with footer links, primaries in view |
| `contrast.mjs <base> <width>` | WCAG contrast of every visible text element against its composited background |
| `lighthouse.sh <out.json>` | Lighthouse mobile (default throttling): perf, a11y, LCP, CLS, FCP, page weight |
| `seed-sample-event.ts [--remove]` | One published on-sale fixture event in a local DB (loopback only) |
| `../build-og-image.mjs` | Regenerates `public/og-default.png` (the source of the social card) |

Local DB used for the redesign: `postgresql://postgres:postgres@localhost:55987/eventsforge`
(see CLAUDE.md "Running the DB-backed suites locally"). Set `PW_CHROMIUM` to the preinstalled
Chromium if the project's Playwright version has no browser downloaded.

**Re-measuring the wordmark split** (`src/components/public/wordmark.tsx`, `FORGE_START`): in a
browser on a page that renders `Events<span>Forge</span>` in the display face, the ratio is
`(span.left - text.left) / text.width`. It was 0.5347 for Plus Jakarta Sans 800 at -0.02em.
