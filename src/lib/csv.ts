/**
 * CSV cell encoding, shared by every export in the product.
 *
 * This was private to `src/app/api/orders/export/route.ts` until the attendee export became a
 * second caller. It is extracted rather than copied for the reason CLAUDE.md's one-definition
 * list records over and over: the dangerous direction of a second copy is not that it drifts
 * loose, it is that it drifts *absent* — and the half that would go missing here is the formula
 * guard, which is a security control rather than a formatting nicety.
 *
 * The attendee export is the more exposed of the two callers, which is what makes the
 * extraction worth doing now. It carries attendee-typed free text — names, emergency contacts,
 * "any medical conditions we should know about" — straight into a file an organizer opens in
 * Excel on the morning of an event.
 */

/**
 * One CSV cell, safe against both CSV syntax and spreadsheet formula injection.
 *
 * **The formula guard runs first and is not optional.** A leading `=`, `+`, `-` or `@` is how
 * Excel, Sheets and Numbers decide a cell is a formula, so an attendee whose name is
 * `=HYPERLINK("http://evil","click")` — or, worse, a `=cmd|...` DDE payload — is a live attack
 * on whoever opens the export. Such a value is prefixed with `'`, which those applications
 * treat as "this is text".
 *
 * Quoting then wraps the cell only when it actually contains a comma, a quote or a newline,
 * doubling any internal `"`. It runs *after* the formula guard so the prefix ends up inside the
 * quotes rather than outside them, where it would be a stray character in the field separator
 * position.
 *
 * Order matters and the two rules are not independent: swapping them puts `'` outside the
 * quotes for any value that needs both, which breaks the CSV and defeats the guard at once.
 */
export function csvCell(value: string): string {
  let cell = value;
  if (/^[=+\-@]/.test(cell)) {
    cell = `'${cell}`;
  }
  if (/[",\r\n]/.test(cell)) {
    cell = `"${cell.replace(/"/g, '""')}"`;
  }
  return cell;
}

/** One CSV record, terminated CRLF per RFC 4180 — which is also what Excel expects. */
export function csvRow(cells: readonly string[]): string {
  return cells.map(csvCell).join(",") + "\r\n";
}
