import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { notFound, redirect } from "next/navigation";
import { METADATA_UNAVAILABLE, metadataOrUnavailable } from "@/lib/safe-metadata";

/**
 * `generateMetadata` runs outside the React tree, so a throw inside it reaches no `error.tsx`
 * boundary — it aborts the response and Next serves its own bare 500. That is what a buyer saw
 * on 2026-08-20 when the Neon compute quota was exhausted, and it is why the wrapper exists.
 *
 * Two properties are load-bearing here, and the second is the dangerous one:
 *
 *   - a failed metadata build degrades to a **noindex** placeholder rather than propagating, so
 *     the page body is the thing that decides the response;
 *   - `notFound()` and `redirect()` are implemented by *throwing*, so a bare `catch` would
 *     swallow them and answer 200 with placeholder metadata for a page that was supposed to
 *     404 or send the visitor to `/sign-in`. `unstable_rethrow` is what keeps those signals
 *     flowing, and nothing else in the suite would notice if it were deleted.
 */
describe("metadataOrUnavailable", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes a successful build straight through", async () => {
    const built = { title: "Real Event" };
    await expect(metadataOrUnavailable("/e/real", async () => built)).resolves.toBe(built);
  });

  it("degrades to the noindex placeholder when the build throws", async () => {
    const result = await metadataOrUnavailable("/e/down", async () => {
      throw new Error("Can't reach database server");
    });
    expect(result).toEqual(METADATA_UNAVAILABLE);
  });

  it("does not swallow notFound()", async () => {
    await expect(
      metadataOrUnavailable("/e/missing", async () => notFound())
    ).rejects.toThrow();
  });

  it("does not swallow redirect()", async () => {
    await expect(
      metadataOrUnavailable("/dashboard", async () => redirect("/sign-in"))
    ).rejects.toThrow();
  });

  it("logs the swallowed failure, since nothing else records that metadata degraded", async () => {
    const spy = vi.spyOn(console, "error");
    await metadataOrUnavailable("/o/acme", async () => {
      throw new Error("boom");
    });
    expect(spy).toHaveBeenCalledOnce();
    expect(String(spy.mock.calls[0]?.[0])).toContain("/o/acme");
  });

  /**
   * The placeholder must never read as "this event does not exist". An outage and a 404 are
   * different answers, and conflating them is how an indexed event URL gets retired by a bad
   * afternoon.
   */
  it("is noindex and carries no event-specific title", () => {
    expect(METADATA_UNAVAILABLE.robots).toEqual({ index: false, follow: false });
    expect(METADATA_UNAVAILABLE.title).toBe("EventsForge");
    expect(String(METADATA_UNAVAILABLE.title)).not.toMatch(/not found/i);
  });
});
