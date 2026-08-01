import { describe, expect, it } from "vitest";
import {
  CATEGORIES,
  CATEGORY_LABELS,
  CATEGORY_SLUGS,
  CITIES,
  CITY_SLUGS,
  getCategoryBySlug,
  getCity,
} from "@/lib/constants";

describe("constants", () => {
  it("city slugs are unique and lowercase — they are route segments and DB values", () => {
    for (const city of CITIES) {
      expect(city.slug).toBe(city.slug.toLowerCase());
      expect(city.slug).toMatch(/^[a-z][a-z-]*$/);
    }
    expect(new Set(CITY_SLUGS).size).toBe(CITY_SLUGS.length);
  });

  it("getCity resolves a known slug and rejects an unknown one", () => {
    expect(getCity("bengaluru")?.label).toBe("Bengaluru");
    expect(getCity("atlantis")).toBeUndefined();
  });

  it("every category has a label and a unique url slug", () => {
    const slugs = Object.values(CATEGORY_SLUGS);
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(CATEGORIES).toHaveLength(Object.keys(CATEGORY_LABELS).length);
    for (const category of CATEGORIES) {
      expect(category.label.length).toBeGreaterThan(0);
      expect(getCategoryBySlug(category.slug)?.value).toBe(category.value);
    }
  });
});
