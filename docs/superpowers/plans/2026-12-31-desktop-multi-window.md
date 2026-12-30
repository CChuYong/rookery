# Desktop multi-window implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let one desktop process open independent views on one running Rookery daemon.

**Architecture:** Each BrowserWindow runs the existing renderer with its own WebSocket. Main owns window lifetime, trusted launch targets and per-WebContents resources. Each view owns its drafts and layout, while committed daemon data stays shared.

**Tech Stack:** Electron, TypeScript, React, Zustand, Vitest.

## Global Constraints

- Node 22 (ABI 127). No daemon runtime imports or new runtime dependencies.
- Preserve the existing navigation guard, CSP, default storage keys, and Cmd/Ctrl+N.
- Mirror user-facing copy in ko and en. Use an isolated home and port for live tests.

---

### Task 1. Window lifetime and storage

**Files:** apps/desktop/src/main/{index,window-shortcuts,window-state}.ts, src/preload/index.ts and src/renderer/{lib/window-storage,lib/useResizableWidth,lib/view-state,store/*}.ts under apps/desktop. Test in apps/desktop/test/main/window-shortcuts.test.ts and apps/desktop/test/multi-window.test.ts.

- [x] Assert physical KeyN requires Shift plus the platform modifier, auto-repeat does not open extra windows, and the smallest free slot can be reused.

```ts
expect(nextWindowSlot([0, 2])).toBe(1);
expect(windowKey("rookery.drafts", 0)).toBe("rookery.drafts");
expect(windowKey("rookery.drafts", 1)).not.toBe(windowKey("rookery.drafts", 0));
```

- [x] Run `npm -w apps/desktop test -- multi-window window-shortcuts` to see missing exports fail.
- [x] Allocate a slot at creation, expose it to preload before Zustand hydration, retain legacy keys in slot zero and namespace additional windows. Save bounds separately. Bind workspace and terminal managers to the IPC sender, dispose watches on reload and destroy PTYs only on window destruction. Parent native dialogs to their sender.
- [x] Run the same tests with terminal-manager, workspace-manager and view-state. Verify each passes before committing.

### Task 2. Open a selected conversation

**Files:** apps/desktop/src/{preload/index.ts,renderer/{App.tsx,main.tsx,types/rookery.d.ts,views/Sessions.tsx,views/RepoTree.tsx,i18n/locales/{ko,en}/app.ts}} and apps/desktop/test/multi-window.test.ts.

- [x] Reject malformed targets. Allow only an internal session or Worker id.

```ts
expect(parseTarget({kind:"worker", id:"w"})).toEqual({kind:"worker", id:"w"});
expect(parseTarget({url:"file:///tmp"})).toBeUndefined();
```

- [x] Add sidebar and row actions. Consume a target once at startup through preload, apply it through the validated view restore path and fetch history. Verify reload follows the latest navigation.
- [x] Run `npm -w apps/desktop test -- multi-window sessions repo-tree i18n`. Check both languages and commit the controls.

### Task 3. Shared updates and notifications

**Files:** apps/desktop/src/{main/index.ts,renderer/{App.tsx,ws/client.ts,lib/window-sync.ts,store/store.ts}}, apps/desktop/test/multi-window.test.ts.

- [x] Test resource selection for successful requests. Reads, failures and message bodies must never be broadcast.

```ts
expect(changedResource("session.pin")).toBe("sessions");
expect(changedResource("session.list")).toBeUndefined();
```

- [x] Broadcast only invalidations after successful writes. Refresh lists through the daemon, clear a deleted selection, sync app preferences, and use one notification source with click routing.
- [x] Run `npm run typecheck && npm -w apps/desktop run typecheck && npm -w apps/desktop test`. Resolve regressions and commit.

### Task 4. Live validation and release

**Files:** apps/desktop/AGENTS.md and this checklist.

- [x] Run `npm run build && npm -w apps/desktop run build`. Launch Electron with disposable user data, ROOKERY_HOME and ROOKERY_PORT.
- [x] Open two windows, verify independent drafts, PTYs and watches, test a shared update and reload, close each in turn and check daemon health.
- [x] Document the persistence policy and lifecycle, record test outcomes, push the feature branch and open a PR against main.

## Verification record

- Node 22.24.0. Both type checks and both production builds passed.
- Root Vitest passed 1,605 tests across 120 files. Desktop Vitest passed 1,635 tests across 188 files.
- The macOS Electron check in `scripts/smoke-desktop-windows.mjs` passed using one isolated daemon, a fake model and three simultaneous windows. It exercises row menus, native keyboard dispatch, a shared turn and pin, isolated drafts, cross-window PTY access, reload and watch lifetimes, slot reuse, and daemon health after closing the last window.
- Windows and Linux shortcut routing was tested at the unit level. Native OS notification delivery and packaged installers were outside the live run.
