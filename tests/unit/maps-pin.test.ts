import { describe, expect, it } from "vitest";
import { parseMapsLocation, venueQuery } from "@/lib/maps";

/**
 * `parseMapsLocation` — reading a dropped pin out of whatever an organizer pasted.
 *
 * Pure and offline by design, so this suite needs no database and no network. What it is really
 * pinning is the *shapes Google actually emits*, because that is the part nobody can reason their
 * way to: the fixtures below are real URL forms, not invented ones.
 *
 * The load-bearing case is the short link. `maps.app.goo.gl/…` is what the Share button on a
 * phone produces — the single most likely thing an organizer will paste — and it carries no
 * coordinates at all. Reporting it as its own outcome rather than as a generic failure is the
 * difference between an organizer fixing it in ten seconds and pasting the same link three times.
 */

describe("parseMapsLocation", () => {
  it("prefers the place record over the viewport centre when both are present", () => {
    // `@` is where the *map* was centred when the URL was copied; `!3d/!4d` is where the *place*
    // is. They differ whenever somebody panned before copying, and the place is the honest answer.
    const url =
      "https://www.google.com/maps/place/Artillery+Centre/@17.4001,78.4100,17z/data=!3m1!4b1!4m6!3m5!1s0x0:0x0!8m2!3d17.3850!4d78.4867";
    const parsed = parseMapsLocation(url);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.latitude).toBe(17.385);
    expect(parsed.longitude).toBe(78.4867);
  });

  it("reads the viewport centre when that is all there is", () => {
    const parsed = parseMapsLocation("https://www.google.com/maps/@17.385044,78.486671,15z");
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.latitude).toBe(17.385044);
      expect(parsed.longitude).toBe(78.486671);
    }
  });

  it.each([
    ["https://maps.google.com/?q=17.385,78.4867", 17.385, 78.4867],
    ["https://www.google.com/maps?query=17.385,78.4867", 17.385, 78.4867],
    ["https://www.google.com/maps?q=loc:17.385,78.4867", 17.385, 78.4867],
    ["https://www.google.com/maps/dir/?api=1&destination=17.385,78.4867", 17.385, 78.4867],
  ])("reads an explicit query point: %s", (url, lat, lng) => {
    const parsed = parseMapsLocation(url);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.latitude).toBe(lat);
      expect(parsed.longitude).toBe(lng);
    }
  });

  it("accepts coordinates typed by hand, with or without a space", () => {
    for (const raw of ["17.385, 78.4867", "17.385,78.4867", "  17.385 , 78.4867  "]) {
      const parsed = parseMapsLocation(raw);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.latitude).toBe(17.385);
    }
  });

  it("tells a short link apart from junk, because the fix is different", () => {
    // THE case that matters. This is what a phone's Share button gives you.
    for (const raw of [
      "https://maps.app.goo.gl/aBcDeF123",
      "https://goo.gl/maps/aBcDeF123",
      // Google's newer generic shortener, and the reason this list grew. A real one pasted into
      // the composer reported NO_COORDINATES, so no "Resolve this link" button appeared and the
      // organizer was told to paste a Maps link — which is exactly what they had pasted.
      //
      // It is deliberately SHORTLINK and not a case of its own even though the sample that found
      // this expands to `google.com/search?...&kgmid=...` and carries no coordinates: the same
      // host also wraps Maps places, which do. The host cannot answer the question, so the
      // resolver is left to, and its "expanded but carried no location" branch is the honest
      // answer for the half that has nothing.
      "https://share.google/jA7AiDzLfJqFiMgB0",
    ]) {
      const parsed = parseMapsLocation(raw);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.reason).toBe("SHORTLINK");
    }

    const junk = parseMapsLocation("Artillery Centre, Golconda");
    expect(junk.ok).toBe(false);
    if (!junk.ok) expect(junk.reason).toBe("NO_COORDINATES");
  });

  it("refuses a pair outside the possible range", () => {
    expect(parseMapsLocation("91, 10").ok).toBe(false);
    expect(parseMapsLocation("-91, 10").ok).toBe(false);
    expect(parseMapsLocation("10, 181").ok).toBe(false);
    expect(parseMapsLocation("10, -181").ok).toBe(false);
  });

  it("CANNOT catch a transposition that is still a real place, and that is the known limit", () => {
    // Swapping an Indian venue's pair gives 78.4867, 17.385 — a latitude in Svalbard and a
    // longitude in the Indian Ocean. Both are inside the valid ranges, so no range check can
    // reject it, and this asserts the parser accepts it rather than pretending otherwise.
    //
    // The defence is the feedback line in the event form, which echoes the numbers back before
    // they are saved. A silent accept would be the trap; a visible one an organizer can read is
    // not. If this ever needs to be stricter, the honest fix is a plausibility check against the
    // event's own city, not a tighter range.
    const swapped = parseMapsLocation("78.4867, 17.385");
    expect(swapped.ok).toBe(true);
  });

  it("does not mistake a number in prose for a location", () => {
    expect(parseMapsLocation("Gate 3, Block 5").ok).toBe(false);
    expect(parseMapsLocation("").ok).toBe(false);
    expect(parseMapsLocation("   ").ok).toBe(false);
  });

  it("rounds to ~11cm rather than storing false precision", () => {
    const parsed = parseMapsLocation("17.38504412345678, 78.48667187654321");
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.latitude).toBe(17.385044);
      expect(parsed.longitude).toBe(78.486672);
    }
  });
});

describe("the reason this parser exists", () => {
  it("a parsed pin overrides the venue text in venueQuery", () => {
    // The whole point: a typed name is a search string Google resolves to whatever it decides
    // that means. Coordinates are not ambiguous, and venueQuery already prefers them — this
    // asserts the two halves meet.
    const parsed = parseMapsLocation("https://www.google.com/maps/@17.385,78.4867,17z");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(
      venueQuery({
        isOnline: false,
        venueName: "Artillery Centre",
        venueAddress: "Golconda",
        cityLabel: "Hyderabad",
        state: "Telangana",
        pincode: null,
        latitude: parsed.latitude,
        longitude: parsed.longitude,
      })
    ).toBe("17.385,78.4867");
  });

  it("falls back to the address when no pin was given", () => {
    expect(
      venueQuery({
        isOnline: false,
        venueName: "Artillery Centre",
        venueAddress: "Golconda",
        cityLabel: "Hyderabad",
        state: "Telangana",
        pincode: null,
        latitude: null,
        longitude: null,
      })
    ).toContain("Artillery Centre");
  });
});
