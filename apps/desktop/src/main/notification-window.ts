import type { WindowTarget } from "../window-target.js";

interface Presence {
  connected: boolean;
  view?: WindowTarget;
}

// Without a target, only the oldest connected window may post OS notifications.
// Resolve clicks again against live windows, preferring an already open view.
export function notificationWindow<T>(windows: ReadonlyMap<T, Presence>, target?: WindowTarget): T | undefined {
  let first: T | undefined;
  for (const [id, { connected, view }] of windows) {
    if (!connected) continue;
    first ??= id;
    if (!target || (view?.kind === target.kind && view.id === target.id)) return id;
  }
  return first;
}
