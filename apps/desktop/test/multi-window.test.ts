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

import { parseTarget } from "../src/window-target.js";
import { targetView } from "../src/renderer/lib/view-state.js";

it("accepts only internal destinations, with no paths or navigation options", () => {
  expect(parseTarget({ kind: "worker", id: "w", url: "file:///tmp" })).toEqual({ kind: "worker", id: "w" });
  for (const value of [null, 1, {}, {url:"file:///tmp"}, {kind:"session", id:""}, {kind:"other", id:"s"}]) {
    expect(parseTarget(value)).toBeUndefined();
  }
  expect(targetView({kind:"worker", id:"w"})).toEqual({showRepos:true, sessionId:null, subId:"w"});
  expect(targetView({kind:"session", id:"s"})).toEqual({showRepos:false, sessionId:"s", subId:null});
});
