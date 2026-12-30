import { expect, it } from "vitest";
import { nextWindowSlot } from "../src/main/window-state.js";
import { windowKey } from "../src/renderer/lib/window-storage.js";

it("reuses closed slots without aliasing any live window", () => {
  expect(nextWindowSlot([])).toBe(0);
  expect(nextWindowSlot([0, 2])).toBe(1);
  expect(nextWindowSlot([2, 1, 0])).toBe(3);
  expect(nextWindowSlot([1])).toBe(0);
});

it("keeps legacy storage in the first window and independently persists the rest", () => {
  for (const key of ["rookery.view", "rookery.drafts", "rookery.ws", "rookery.layout", "rookery.term"]) {
    expect(windowKey(key, 0)).toBe(key);
    expect(new Set([0,1,2].map(slot => windowKey(key, slot))).size).toBe(3);
  }
});
