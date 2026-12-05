import { afterEach, describe, expect, it, vi } from "vitest";
import { TodoSlot } from "@/components/public/home/todo-slot";
import { HOME_PENDING } from "@/lib/constants";

/**
 * The homepage's unverified-fact holes (HOME_PENDING) must never reach a prospect. A TodoSlot
 * renders in development so the owner sees what is missing, and nothing in production.
 */
describe("homepage placeholders", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("renders nothing in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(TodoSlot({ need: "anything" })).toBeNull();
  });

  it("is visible outside production, so the hole is noticed", () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(TodoSlot({ need: "anything" })).not.toBeNull();
  });

  it("every pending fact is either null or a real, non-empty value", () => {
    for (const [key, value] of Object.entries(HOME_PENDING)) {
      if (value === null) continue;
      const text = typeof value === "string" ? value : Object.values(value).join("");
      expect(text.trim(), key).not.toBe("");
      expect(text, key).not.toMatch(/TODO|lorem|example\.com|xxx/i);
    }
  });
});
