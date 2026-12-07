# Web fonts (self-hosted)

`src/app/layout.tsx` loads these with `next/font/local`. They are Google Fonts' own `latin` and
`latin-ext` subsets, downloaded once and committed, so no build, `next dev` or CI run depends on
fonts.googleapis.com. That dependency broke every e2e run on 2026-12-07, when Google's response
changed to `fonts.gstatic.com/l/font?kit=…` URLs that Next 16.1's Turbopack could not resolve.

| File | Family | Weights in the file | Notes |
|---|---|---|---|
| `PlusJakartaSans-latin.woff2` | Plus Jakarta Sans | variable, 200–800 | headings, wordmark |
| `PlusJakartaSans-latin-ext.woff2` | Plus Jakarta Sans | variable, 200–800 | has `₹` |
| `SourceSans3-latin.woff2` | Source Sans 3 | variable, 200–900 | body text |
| `SourceSans3-latin-ext.woff2` | Source Sans 3 | variable, 200–900 | has `₹` |
| `JetBrainsMono-latin.woff2` | JetBrains Mono | variable, 400–800 | figures and codes |
| `JetBrainsMono-latin-ext.woff2` | JetBrains Mono | variable, 400–800 | no `₹` upstream |

All three are under the SIL Open Font License 1.1; the licence for each is beside it
(`OFL-*.txt`).

## Refreshing them

Ask Google for the stylesheet with a current desktop Chrome user agent, which is what makes it
return plain `/s/…woff2` URLs, then take the `/* latin */` and `/* latin-ext */` blocks:

```bash
UA="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36"
curl -s -A "$UA" "https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@700;800&family=Source+Sans+3:wght@400;600;700&family=JetBrains+Mono:wght@500;700&display=swap"
```

Each family's weights share one variable file per subset. Download each `src: url(...)` with
`curl -o`, and if Google's `unicode-range` values have changed, copy them into the matching
`declarations` in `layout.tsx`. The browser downloads a `latin-ext` file only when a page uses a
character in its range, so a range that drifts wider than the file's real coverage either loads
it on every page or sends characters to the system font.
