/**
 * The homepage hero visual: a phone holding a ticket, and the door scanner's green verdict.
 *
 * **Everything here is sample data, and it says so on screen.** No real person, organizer or
 * event is named. The QR is a decorative pattern generated below, deliberately *not* a
 * scannable symbol: a homepage image that scanned as a real ticket would be a support ticket.
 *
 * **The scanner card mirrors the real one** (`src/components/scan/scanner-screen.tsx`): the
 * status bar reads "N on the list · Offline", the verdict reads "Let them in" over the
 * holder's name and `tier · code`. A mockup showing UI the product does not have (an
 * "entry 142/500" counter, say) is a claim, and a false one.
 *
 * Pure HTML/CSS/SVG, server-rendered, no images and no client JS — so it costs no request,
 * cannot shift layout on load (every box has a fixed size), and stays crisp at any DPR.
 * The QR plate is white because DESIGN.md §1 gives the ticket QR its one white surface.
 */

const QR_SIZE = 25;

/** Deterministic decorative QR-like pattern: three finder squares plus seeded noise. */
function qrPath(): string {
  const cells: boolean[][] = Array.from({ length: QR_SIZE }, () => Array(QR_SIZE).fill(false));
  let seed = 20261205;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const inFinder = (x: number, y: number) =>
    (x < 8 && y < 8) || (x >= QR_SIZE - 8 && y < 8) || (x < 8 && y >= QR_SIZE - 8);
  for (let y = 0; y < QR_SIZE; y++) {
    for (let x = 0; x < QR_SIZE; x++) {
      if (!inFinder(x, y)) cells[y][x] = rand() > 0.52;
    }
  }
  const finder = (ox: number, oy: number) => {
    for (let y = 0; y < 7; y++) {
      for (let x = 0; x < 7; x++) {
        const ring = x === 0 || y === 0 || x === 6 || y === 6;
        const core = x >= 2 && x <= 4 && y >= 2 && y <= 4;
        cells[oy + y][ox + x] = ring || core;
      }
    }
  };
  finder(0, 0);
  finder(QR_SIZE - 7, 0);
  finder(0, QR_SIZE - 7);
  let d = "";
  for (let y = 0; y < QR_SIZE; y++) {
    for (let x = 0; x < QR_SIZE; x++) if (cells[y][x]) d += `M${x} ${y}h1v1h-1z`;
  }
  return d;
}

const QR_D = qrPath();

const SAMPLE = {
  event: "Weekend Trek",
  when: "SAT 14 FEB · 05:30",
  holder: "Sample attendee",
  tier: "General",
  code: "EF-SAMPLE-01",
  onList: 500,
} as const;

export function HeroVisual() {
  return (
    <figure className="relative mx-auto w-full max-w-[20rem] sm:max-w-[26rem]">
      <figcaption className="mb-3 flex justify-center lg:justify-end">
        {/* Plain muted text, not a chip: it has to be legible, not loud. It used to be an
            amber pill, which spent the reserved signature colour (DESIGN.md §7.2) on a caption. */}
        <span className="label-caps text-[var(--ink-faint)]">Sample ticket · illustrative data</span>
      </figcaption>

      <div
        role="img"
        aria-label={`Sample: a phone showing a ticket for "${SAMPLE.event}" with a QR code, and the door scanner showing "Let them in" for ${SAMPLE.holder}, ${SAMPLE.tier}, ${SAMPLE.code}. Offline, ${SAMPLE.onList} on the list.`}
        className="relative h-[21.5rem] sm:h-[29rem]"
      >
        {/* ── The phone with the ticket ─────────────────────────────────── */}
        <div className="absolute top-0 right-0 w-[11.75rem] rounded-[2rem] border border-[var(--line-strong)] bg-[var(--surface-sunk)] p-2.5 shadow-[var(--shadow-lit)] sm:w-[15.5rem] sm:rounded-[2.25rem]">
          <div className="overflow-hidden rounded-[1.75rem] bg-[var(--surface)]">
            <div className="mx-auto mt-2 h-1.5 w-14 rounded-full bg-[var(--line-strong)]" />
            <div className="space-y-3 px-4 pt-4 pb-5">
              <div>
                <p className="label-caps text-[var(--ink-muted)]">Your ticket</p>
                <p className="mt-1 font-[family-name:var(--font-display)] text-base leading-tight font-bold sm:text-lg">
                  {SAMPLE.event}
                </p>
                <p className="numeric mt-1 text-[11px] text-[var(--ink-muted)]">{SAMPLE.when}</p>
                <p className="numeric mt-1 truncate text-[11px] text-[var(--ink-muted)]">{SAMPLE.holder}</p>
              </div>
              <div className="rounded-[var(--radius-base)] bg-white p-3">
                <svg
                  viewBox={`-2 -2 ${QR_SIZE + 4} ${QR_SIZE + 4}`}
                  className="block aspect-square w-full"
                  shapeRendering="crispEdges"
                  aria-hidden="true"
                >
                  <path d={QR_D} fill="#0a0b1e" />
                </svg>
              </div>
            </div>
          </div>
        </div>

        {/* ── The scanner's verdict, overlapping the phone ─────────────── */}
        <div className="absolute bottom-0 left-0 w-[11.25rem] overflow-hidden rounded-[var(--radius-lg)] border border-[var(--line-strong)] bg-[var(--canvas)] shadow-[var(--shadow-raised)] sm:w-[14.5rem]">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--line)] px-3 py-2">
            <div className="min-w-0">
              <p className="numeric truncate text-[11px] font-semibold">{SAMPLE.onList} on the list</p>
              <p className="text-[10px] text-[var(--ink-muted)]">Offline · all synced</p>
            </div>
            <span className="label-caps shrink-0 text-[9px] text-[var(--ink-muted)]">Door</span>
          </div>
          <div className="p-3">
            <div className="rounded-[var(--radius-base)] border border-[var(--positive)] bg-[var(--positive)]/15 p-3 text-center">
              <svg viewBox="0 0 24 24" className="mx-auto size-6 text-[var(--positive)]" aria-hidden="true">
                <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeWidth="2" />
                <path d="m8 12 3 3 5-6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <p className="mt-1 font-[family-name:var(--font-display)] text-lg leading-tight font-bold">
                Let them in
              </p>
              <p className="text-xs font-semibold">{SAMPLE.holder}</p>
              <p className="numeric text-[10px] text-[var(--ink-muted)]">
                {SAMPLE.tier} · {SAMPLE.code}
              </p>
            </div>
          </div>
        </div>
      </div>
    </figure>
  );
}
