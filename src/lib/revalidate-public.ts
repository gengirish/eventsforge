import { revalidatePath } from "next/cache";

/**
 * Refresh cached public pages after an organizer changes what they show (QA Phase 3: hiding an
 * event, renaming an org). Without it `/` and `/o/<slug>` serve the old answer for up to their
 * ISR window (five minutes), and a cached `/o/<old>` 404 or redirect outlives the rename.
 *
 * **Never throws.** The write it follows has already committed; a cache refresh that fails (or
 * runs outside a Next request, as in a unit test or a script) must not turn a successful save into
 * a 500. The worst case is the ISR window the pages had before this existed.
 */
export function revalidatePublicPaths(paths: readonly string[]): void {
  for (const path of paths) {
    try {
      revalidatePath(path);
    } catch (err) {
      console.warn(
        `[revalidate] ${path} not refreshed; it will update within its ISR window:`,
        err instanceof Error ? err.message : err
      );
    }
  }
}
