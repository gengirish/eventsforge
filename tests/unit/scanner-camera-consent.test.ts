import { describe, expect, it } from "vitest";
import {
  CAMERA_CONSENT_KEY,
  cameraMayRun,
  loadCameraConsent,
  saveCameraConsent,
  type ConsentStorage,
} from "@/components/scan/camera-consent";

/**
 * U13 (live test 2026-12-09): the scanner opened the camera on any device that loaded it,
 * a laptop included. The camera now waits for a Start camera tap, and the tap is remembered per
 * device once the camera has actually run.
 */

function memoryStorage(seed: Record<string, string> = {}): ConsentStorage & { data: Record<string, string> } {
  const data = { ...seed };
  return {
    data,
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = String(v);
    },
    removeItem: (k) => {
      delete data[k];
    },
  };
}

const throwing: ConsentStorage = {
  getItem: () => {
    throw new Error("SecurityError");
  },
  setItem: () => {
    throw new Error("QuotaExceededError");
  },
  removeItem: () => {
    throw new Error("SecurityError");
  },
};

describe("camera consent storage", () => {
  it("is not given on a device that was never asked", () => {
    expect(loadCameraConsent(memoryStorage())).toBe(false);
  });

  it("is remembered once saved, under the scanner's own prefix", () => {
    const s = memoryStorage();
    saveCameraConsent(s);
    expect(CAMERA_CONSENT_KEY.startsWith("ef.scan.")).toBe(true);
    expect(s.data[CAMERA_CONSENT_KEY]).toBeDefined();
    expect(loadCameraConsent(s)).toBe(true);
  });

  it("is device-wide, not keyed by event", () => {
    // One key, no event id in it: a phone that worked Friday's door is not asked again Saturday.
    const s = memoryStorage();
    saveCameraConsent(s);
    expect(Object.keys(s.data)).toEqual([CAMERA_CONSENT_KEY]);
  });

  it("reads anything other than the exact stored marker as not given", () => {
    for (const v of ["", "true", "1", "STARTED", "denied"]) {
      expect(loadCameraConsent(memoryStorage({ [CAMERA_CONSENT_KEY]: v }))).toBe(false);
    }
  });

  it("fails closed and never throws when storage is unusable", () => {
    expect(loadCameraConsent(throwing)).toBe(false);
    expect(() => saveCameraConsent(throwing)).not.toThrow();
    expect(loadCameraConsent(null)).toBe(false);
    expect(() => saveCameraConsent(null)).not.toThrow();
  });

  it("defaults to no consent outside a browser", () => {
    // vitest runs in node: no window, so the default storage resolves to null.
    expect(loadCameraConsent()).toBe(false);
    expect(() => saveCameraConsent()).not.toThrow();
  });
});

describe("cameraMayRun — the hook's `enabled`", () => {
  const ready = { hasList: true, mode: "entry" as const, mealCount: 0, requested: true };

  it("runs once there is a list, a mode, and the operator has asked", () => {
    expect(cameraMayRun(ready)).toBe(true);
  });

  it("never runs before the operator asks — the laptop case", () => {
    expect(cameraMayRun({ ...ready, requested: false })).toBe(false);
    expect(cameraMayRun({ ...ready, mode: "food", mealCount: 5, requested: false })).toBe(false);
  });

  it("keeps the earlier conditions: no list, unknown mode, food with no coupons", () => {
    expect(cameraMayRun({ ...ready, hasList: false })).toBe(false);
    expect(cameraMayRun({ ...ready, mode: null })).toBe(false);
    expect(cameraMayRun({ ...ready, mode: "food", mealCount: 0 })).toBe(false);
    expect(cameraMayRun({ ...ready, mode: "food", mealCount: 3 })).toBe(true);
  });
});
