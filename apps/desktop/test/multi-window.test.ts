import { notificationWindow } from "../src/main/notification-window.js";
import { expect, it } from "vitest";
import { nextWindowSlot } from "../src/main/window-state.js";
import { windowKey } from "../src/renderer/lib/window-storage.js";
import { parseTarget } from "../src/window-target.js";
import { targetView } from "../src/renderer/lib/view-state.js";
import { changedResource } from "../src/renderer/lib/window-sync.js";
import { WsClient, type SocketLike } from "../src/renderer/ws/client.js";
import { useStore } from "../src/renderer/store/store.js";
import { initialLocation } from "../src/renderer/store/navigation.js";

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

it("accepts only internal destinations, with no paths or navigation options", () => {
  expect(parseTarget({ kind: "worker", id: "w", url: "file:///tmp" })).toEqual({ kind: "worker", id: "w" });
  for (const value of [null, 1, {}, {url:"file:///tmp"}, {kind:"session", id:""}, {kind:"other", id:"s"}]) {
    expect(parseTarget(value)).toBeUndefined();
  }
  expect(targetView({kind:"worker", id:"w"})).toEqual({showRepos:true, sessionId:null, subId:"w"});
  expect(targetView({kind:"session", id:"s"})).toEqual({showRepos:false, sessionId:"s", subId:null});
});

it("only invalidates peer snapshots after successful writes", async () => {
  expect(changedResource("session.pin")).toBe("sessions");
  expect(changedResource("session.list")).toBeUndefined();
  expect(changedResource("worker.setModel")).toBe("fleet");
  expect(changedResource("repos.update")).toBe("repos");
  expect(changedResource("settings.set")).toBe("settings");
  const socket: SocketLike = { send() {}, close() {}, onopen:null, onclose:null, onmessage:null };
  const changes: string[] = [];
  const client = new WsClient(() => socket, () => {}, type => changes.push(type));
  client.start();
  const a = client.request({ type: "session.delete", sessionId: "s" });
  const b = client.request({ type: "settings.set", settings: { masterName: "private" } });
  expect(changes).toEqual([]);
  socket.onmessage!(JSON.stringify({ type: "error", reqId: "q0", message: "busy" }));
  await expect(a).rejects.toThrow("busy");
  socket.onmessage!(JSON.stringify({ type: "settings.result", reqId: "q1", settings: {} }));
  await b;
  expect(changes).toEqual(["settings.set"]);
  client.stop();
});

it("a deletion in another window clears stale selection and history without dropping unrelated pages", () => {
  const session = { ...initialLocation, sessionId: "s" };
  const worker = { ...session, showRepos: true, subId: "w" };
  useStore.setState({ activeSessionId: "s", activeWorkerId: "w", navBack: [session, worker], navFwd: [] });
  useStore.getState().setSessions([]);
  expect(useStore.getState().activeSessionId).toBeNull();
  expect(useStore.getState().navBack).toEqual([{ ...worker, sessionId: null }]);
  useStore.getState().completeWorkerDeletion("w");
  expect(useStore.getState().activeWorkerId).toBeNull();
  expect(useStore.getState().navBack).toEqual([]);
});

it("elects one notifier and routes clicks to a surviving matching view", () => {
  const session = { kind: "session", id: "same" } as const;
  const worker = { kind: "worker", id: "same" } as const;
  const windows = new Map([
    [1, { connected: false, view: session }],
    [2, { connected: true, view: worker }],
    [3, { connected: true, view: session }],
  ]);
  expect(notificationWindow(windows)).toBe(2);
  expect(notificationWindow(windows, session)).toBe(3);
  windows.delete(3);
  expect(notificationWindow(windows, session)).toBe(2);
  windows.delete(2);
  expect(notificationWindow(windows)).toBeUndefined();
});
