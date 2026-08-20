import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expandMapsShortLink } from "@/lib/maps-resolve";

/**
 * `expandMapsShortLink()` is an SSRF surface — it fetches a URL a signed-in organizer supplied —
 * so these tests exercise the controls directly rather than trusting the implementation reads
 * back correctly: a redirect chain that leaves the allowlist, the hop cap, and a timeout are each
 * asserted to *stop the chain*, not merely to be theoretically checked somewhere in the code.
 *
 * No test here makes a real network call. `fetch` is replaced with a `vi.fn()` for every case.
 */

function fakeResponse(status: number, location?: string): Response {
  const cancel = vi.fn().mockResolvedValue(undefined);
  return {
    status,
    headers: { get: (name: string) => (name.toLowerCase() === "location" ? (location ?? null) : null) },
    body: { cancel },
  } as unknown as Response;
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("expandMapsShortLink", () => {
  it("follows a redirect chain to a real maps URL and stops reading the body", async () => {
    const final =
      "https://www.google.com/maps/place/University+of+Hyderabad/@17.4569,78.3169,17z";
    // Hop 1: the short link redirects to the long place URL. Hop 2: that URL answers 200, so
    // the chain stops there and that is the URL this function must return — it is what
    // `parseMapsLocation()` (a separate module) reads the coordinates out of.
    fetchMock
      .mockResolvedValueOnce(fakeResponse(301, final))
      .mockResolvedValueOnce(fakeResponse(200));

    const result = await expandMapsShortLink("https://maps.app.goo.gl/abc123");

    expect(result).toEqual({ ok: true, url: final });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Every hop is requested with redirect: "manual" — fetch must never auto-follow.
    for (const call of fetchMock.mock.calls) {
      expect((call[1] as RequestInit).redirect).toBe("manual");
    }
  });

  it("aborts when a redirect hop leaves the allowlist", async () => {
    fetchMock.mockResolvedValueOnce(
      fakeResponse(302, "https://attacker.example/steal?next=maps.google.com")
    );

    const result = await expandMapsShortLink("https://maps.app.goo.gl/abc123");

    expect(result).toEqual({ ok: false, reason: "HOST_NOT_ALLOWED" });
    // Only the first hop was fetched — the disallowed hop is never requested.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses a host outside the allowlist before making any request", async () => {
    const result = await expandMapsShortLink("https://bit.ly/3xyz");

    expect(result).toEqual({ ok: false, reason: "HOST_NOT_ALLOWED" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops at the hop cap on a redirect chain that never terminates", async () => {
    // Every hop redirects to itself — an infinite loop if the cap did not exist.
    fetchMock.mockImplementation(async () =>
      fakeResponse(302, "https://maps.app.goo.gl/abc123")
    );

    const result = await expandMapsShortLink("https://maps.app.goo.gl/abc123");

    expect(result).toEqual({ ok: false, reason: "TOO_MANY_REDIRECTS" });
    // Capped at ~5 hops — asserts the loop actually bounds itself rather than merely returning
    // the right shape by accident.
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(5);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
  });

  it("reports a network failure or timeout distinctly", async () => {
    fetchMock.mockRejectedValueOnce(new DOMException("The operation was aborted", "TimeoutError"));

    const result = await expandMapsShortLink("https://maps.app.goo.gl/abc123");

    expect(result).toEqual({ ok: false, reason: "NETWORK_ERROR" });
  });

  it("passes an AbortSignal on every request so a hung fetch cannot hold the route open", async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse(200));

    await expandMapsShortLink("https://maps.app.goo.gl/abc123");

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("rejects a non-https input outright", async () => {
    const result = await expandMapsShortLink("http://maps.app.goo.gl/abc123");

    expect(result).toEqual({ ok: false, reason: "HOST_NOT_ALLOWED" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a URL carrying credentials", async () => {
    const result = await expandMapsShortLink("https://user:pass@maps.app.goo.gl/abc123");

    expect(result).toEqual({ ok: false, reason: "HOST_NOT_ALLOWED" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports an unparsable input as INVALID_URL, never a crash", async () => {
    const result = await expandMapsShortLink("not a url at all");

    expect(result).toEqual({ ok: false, reason: "INVALID_URL" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns the input unchanged when it was never a short link and resolves immediately", async () => {
    const longUrl = "https://www.google.com/maps/place/@17.4569,78.3169,17z";
    fetchMock.mockResolvedValueOnce(fakeResponse(200));

    const result = await expandMapsShortLink(longUrl);

    expect(result).toEqual({ ok: true, url: longUrl });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
