import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isMapsConfigured, mapsDirectionsUrl, mapsEmbedUrl, venueQuery } from "@/lib/maps";
import type { MapPlace } from "@/lib/maps";

/**
 * These are pure URL builders, so the tests are cheap — but two of the properties below are the
 * kind that only ever fail in production: a venue at latitude 0, and an address containing a
 * character that must not travel raw in a query string.
 */

const KEY = "NEXT_PUBLIC_GOOGLE_MAPS_API_KEY";
const original = process.env[KEY];

const place = (over: Partial<MapPlace> = {}): MapPlace => ({
  isOnline: false,
  venueName: "University of Hyderabad",
  venueAddress: "Prof. C.R. Rao Road, Gachibowli",
  cityLabel: "Hyderabad",
  state: "Telangana",
  pincode: "500046",
  latitude: null,
  longitude: null,
  ...over,
});

beforeEach(() => {
  delete process.env[KEY];
});

afterEach(() => {
  if (original === undefined) delete process.env[KEY];
  else process.env[KEY] = original;
});

describe("venueQuery", () => {
  it("prefers coordinates over the address text", () => {
    expect(venueQuery(place({ latitude: 17.4569, longitude: 78.3169 }))).toBe("17.4569,78.3169");
  });

  it("treats latitude 0 as a real latitude, not as missing", () => {
    // `if (place.latitude)` would drop every venue on the equator into the text branch. The
    // meridian case is the same bug on the other axis.
    expect(venueQuery(place({ latitude: 0, longitude: 78.3169 }))).toBe("0,78.3169");
    expect(venueQuery(place({ latitude: 17.4569, longitude: 0 }))).toBe("17.4569,0");
    expect(venueQuery(place({ latitude: 0, longitude: 0 }))).toBe("0,0");
  });

  it("falls back to the address when only one coordinate is present", () => {
    // Half a coordinate pair is not a location. Using it would pin the map at zero on the
    // missing axis — silently, and somewhere in the ocean.
    const q = venueQuery(place({ latitude: 17.4569, longitude: null }));
    expect(q).toContain("University of Hyderabad");
    expect(q).not.toContain("17.4569");
  });

  it("ignores NaN and Infinity rather than emitting them into a URL", () => {
    expect(venueQuery(place({ latitude: Number.NaN, longitude: 78.3 }))).toContain("University");
    expect(venueQuery(place({ latitude: Number.POSITIVE_INFINITY, longitude: 78.3 }))).toContain(
      "University"
    );
  });

  it("joins the address parts it has, in order", () => {
    expect(venueQuery(place())).toBe(
      "University of Hyderabad, Prof. C.R. Rao Road, Gachibowli, Hyderabad, Telangana, 500046"
    );
  });

  it("skips absent and whitespace-only parts without leaving empty segments", () => {
    const q = venueQuery(
      place({ venueName: "  ", venueAddress: null, state: null, pincode: "   " })
    );
    expect(q).toBe("Hyderabad");
  });

  it("returns null for an online event, whatever venue data is left over", () => {
    // An event flipped from physical to online can still carry a stale address. A map to it
    // would send someone to a building nobody is in.
    expect(venueQuery(place({ isOnline: true }))).toBeNull();
    expect(venueQuery(place({ isOnline: true, latitude: 17.4, longitude: 78.3 }))).toBeNull();
  });

  it("returns null when there is no venue at all", () => {
    expect(
      venueQuery({
        isOnline: false,
        venueName: null,
        venueAddress: null,
        cityLabel: null,
        state: null,
        pincode: null,
        latitude: null,
        longitude: null,
      })
    ).toBeNull();
  });
});

describe("mapsEmbedUrl", () => {
  it("returns null when no key is configured", () => {
    expect(isMapsConfigured()).toBe(false);
    expect(mapsEmbedUrl(place())).toBeNull();
  });

  it("builds a place embed when the key is set", () => {
    process.env[KEY] = "test-key";
    expect(isMapsConfigured()).toBe(true);

    const url = new URL(mapsEmbedUrl(place({ latitude: 17.4569, longitude: 78.3169 }))!);
    expect(url.origin + url.pathname).toBe("https://www.google.com/maps/embed/v1/place");
    expect(url.searchParams.get("key")).toBe("test-key");
    expect(url.searchParams.get("q")).toBe("17.4569,78.3169");
  });

  it("escapes an address rather than splicing it into the query raw", () => {
    process.env[KEY] = "test-key";
    const url = new URL(
      mapsEmbedUrl(place({ venueName: "Hall A & B", venueAddress: "Road #3?x=1" }))!
    );
    // Round-tripping through URL proves the ampersand did not become a second parameter and
    // the '?' did not truncate the query.
    expect(url.searchParams.get("q")).toContain("Hall A & B");
    expect(url.searchParams.get("q")).toContain("Road #3?x=1");
    expect(url.searchParams.get("key")).toBe("test-key");
  });

  it("returns null for a locatable-free venue even with a key", () => {
    process.env[KEY] = "test-key";
    expect(mapsEmbedUrl(place({ isOnline: true }))).toBeNull();
  });
});

describe("mapsDirectionsUrl", () => {
  it("works with no key at all — this is the link that must never be gated", () => {
    expect(isMapsConfigured()).toBe(false);
    const url = new URL(mapsDirectionsUrl(place())!);
    expect(url.origin + url.pathname).toBe("https://www.google.com/maps/dir/");
    expect(url.searchParams.get("api")).toBe("1");
    expect(url.searchParams.get("destination")).toContain("University of Hyderabad");
  });

  it("never carries the API key", () => {
    process.env[KEY] = "test-key";
    expect(mapsDirectionsUrl(place())).not.toContain("test-key");
  });

  it("returns null for an online event", () => {
    expect(mapsDirectionsUrl(place({ isOnline: true }))).toBeNull();
  });
});
