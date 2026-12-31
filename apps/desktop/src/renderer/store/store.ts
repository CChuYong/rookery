import type { ImageRef } from "@daemon/core/image-input.js";
import type { SpeedPreference } from "@daemon/core/speed.js";
import { create } from "zustand";
import type { CoreEvent, WorkerEventData, SlackStatus } from "@daemon/core/events.js";
import type { UsageSnapshot } from "@daemon/core/usage.js";
import type { SettingsValues } from "@daemon/core/settings.js";
import type { IntegrationsStatus, WorkerRow, CodexModelInfo, CodexAuthStatus } from "@daemon/protocol/messages.js";
import type { AuthStatus } from "@daemon/core/auth-status.js";
import type { Automation } from "@daemon/persistence/repositories.js";
import type { CommandCandidate } from "@daemon/core/capabilities/commands.js";
import type { WorkflowAgentHistoryEntry, WorkflowRunSnapshot } from "@daemon/core/workflow-activity.js";
import { emptyState, reduceEvent, applySubEvent, seedSessionLog, seedWorkflowRuns as mergeWorkflowRuns, syncWorkflowTools, workflowHistoryLog } from "./reduce.js";
import type { AppState, FleetRow, LogItem } from "./reduce.js";
import { navigate as navGo, replace as navReplace, back as navBackFn, forward as navFwdFn, reset as navReset } from "./navigation.js";
import type { Location, Overlay, NavState } from "./navigation.js";
import { runGuarded } from "../lib/leave-guard.js";
import { MODELS } from "../lib/models.js";
import type { ModelOption } from "../lib/models.js";

interface Store extends AppState {
  setSpeedIntent: (kind: "master" | "worker", id: string, speed: SpeedPreference | null) => void;
  invalidateSpeed: (kind: "master" | "worker", id: string) => void;
  sessions: Array<{ id: string; cwd: string; status: string; lastActivity: string; origin: string; originRef?: string | null; label?: string | null; archived?: boolean; pinned?: boolean; speed?: SpeedPreference | null; provider?: string }>;
  // ── Single location (navigation) model — overlay/showRepos/activeSessionId/activeWorkerId together form one Location.
  // All transitions go through navigate/goBack/goForward (browser-style history). canBack/Fwd derive from navBack/navFwd.length.
  overlay: Overlay; // Main-area full page (settings/new session/automation) — null means the normal session/Repos view
  showRepos: boolean; // Sessions ↔ Repos
  activeSessionId: string | null;
  activeWorkerId: string | null;
  repoSettingsId: string | null;
  navBack: Location[];
  navFwd: Location[];
  navigate: (patch: Partial<Location>) => void;
  navigateReplace: (patch: Partial<Location>) => void; // navigate without a back entry (replaces the current one)
  goBack: () => void;
  goForward: () => void;
  restoreLocation: (loc: Location) => void; // Set location without pushing history (restore entry)
  // Whether the initial lists have arrived at least once — prevents state restore/prune from running before fleet arrives and wiping the worker page.
  sessionsLoaded: boolean;
  fleetLoaded: boolean;
  // Initial list fetch rejected (and hasn't succeeded since) — Sessions/RepoTree show an inline error+retry row instead of
  // staying permanently blank when `!loaded` (audit #14). Cleared by a subsequent successful setSessions/setFleet.
  sessionsLoadFailed: boolean;
  fleetLoadFailed: boolean;
  setSessionsLoadFailed: (v: boolean) => void;
  setFleetLoadFailed: (v: boolean) => void;
  repos: Array<{ id: string; name: string; path: string; description: string; base: string | null }>;
  daemon: "up" | "down" | "starting";
  daemonNote: string | null; // Specific cause of daemon down (e.g. Node ABI mismatch) — shown in the banner when present
  slack: SlackStatus;
  usage: UsageSnapshot | null;
  setUsage: (usage: UsageSnapshot) => void;
  // Set once usage.get has failed repeatedly with nothing loaded yet — lets UsagePanel show an explicit
  // "couldn't load" hint instead of staying blank forever (audit #55). Cleared by the next successful setUsage.
  usageLoadFailed: boolean;
  setUsageLoadFailed: (v: boolean) => void;
  // usage.get keeps answering but with no numbers (ccusage missing / not logged in / still aggregating) — after a few
  // such answers the panel says "no usage data" instead of "loading…" forever (audit #46).
  usageEmpty: boolean;
  setUsageEmpty: (v: boolean) => void;
  settings: SettingsValues | null;
  setSettings: (settings: SettingsValues) => void;
  settingsLoadFailed: boolean; // settings.get rejected and hasn't succeeded since (audit #45)
  setSettingsLoadFailed: (v: boolean) => void;
  // List of available models (live from the daemon's models.list, or the static fallback). Shared by the settings, spawn, and session model pickers.
  models: ModelOption[];
  setModels: (models: ModelOption[]) => void;
  // Live codex model/effort catalog (from the daemon's codex.models.list), or null if it couldn't be fetched
  // (codex missing/unauthed/timeout) — unlike `models`, null is stored as-is (no static fallback): a null list
  // means the 4 codex model/effort surfaces degrade to today's free-text input rather than guessing a stale list.
  codexModels: CodexModelInfo[] | null;
  setCodexModels: (codexModels: CodexModelInfo[] | null) => void;
  // codex backend auth readiness (codex.authStatus). Tri-state: null = not probed yet (transient "checking");
  // "unavailable" = the probe ran but couldn't determine (codex missing/broken — distinct from a stuck spinner,
  // since unlike Claude's always-resolving probe, codex's returns null when the app-server can't be spawned);
  // object = a real status. A not-authed codex still resolves to { method:"none" }, NOT "unavailable".
  codexAuthStatus: CodexAuthStatus | "unavailable" | null;
  setCodexAuthStatus: (codexAuthStatus: CodexAuthStatus | "unavailable" | null) => void;
  // External MCP server (rookery-as-MCP) status: exposure scope + computed URL (null when off). Fetched via mcp.status.
  mcpStatus: { scope: "off" | "readonly" | "full"; url: string | null } | null;
  setMcpStatus: (mcpStatus: { scope: "off" | "readonly" | "full"; url: string | null } | null) => void;
  // Linear/GitHub integration connection status (on-demand pull). Used by the spawn dialog and the settings integrations section.
  integrations: IntegrationsStatus | null;
  setIntegrations: (i: IntegrationsStatus) => void;
  integrationsFailed: boolean; // integrations.status rejected → "couldn't check" instead of "checking…" forever (audit #47)
  setIntegrationsFailed: (v: boolean) => void;
  // Active Claude auth (api key vs subscription OAuth) — shown in Settings → Claude.
  authStatus: AuthStatus | null;
  setAuthStatus: (a: AuthStatus) => void;
  authStatusFailed: boolean; // auth.status rejected (audit #47)
  setAuthStatusFailed: (v: boolean) => void;
  // Per-UI-session model/effort/permissionMode overrides (independent of the default settings). Unset keys fall back to the global defaults.
  overrides: Record<string, { model?: string; effort?: string; permissionMode?: string }>;
  setOverride: (sid: string, patch: { model?: string; effort?: string; permissionMode?: string }) => void;
  // Slash command/skill candidates for the currently active conversation pane (refreshed when the context changes).
  commands: CommandCandidate[];
  setCommands: (commands: Store["commands"]) => void;
  // Workers that settled (idle/done/error/failed) while the user wasn't looking = unread. Cleared when opened (select) or when running again.
  attention: Record<string, boolean>;
  // Whether a master turn is in progress (per session) — server-authoritative via the agent.status event. Unlike busy (optimistic, this-window-only), it reflects across all clients.
  running: Record<string, boolean>;
  // On reconnect, seed the running indicator from the persisted status in session.list (restore the initial state without missing events). Only once, on connect.
  seedRunningFromSessions: (sessions: { id: string; status: string }[]) => void;
  // Sessions whose turn ended (idle) while not being looked at = unread. The session-side counterpart of worker attention (a separate map — so it isn't swept by the setFleet prune).
  sessionAttention: Record<string, boolean>;
  clearAttention: (workerId: string) => void; // attention-queue tier-2 dismiss (worker review)
  clearSessionAttention: (sessionId: string) => void; // attention-queue tier-2 dismiss (session review)
  // requestIds of interaction cards the daemon has announced since the last (re)connect (see the store creator).
  liveInteractionIds: Set<string>;
  resetLiveInteractions: () => void;
  // Monotonic counter bumped on every ws (re)connect. pending master bubbles are stamped with it so the history seed can prune pre-reconnect ghosts (audit #17).
  connectionEpoch: number;
  bumpConnectionEpoch: () => void;
  applyEvent: (e: CoreEvent) => void;
  setSessions: (s: Store["sessions"]) => void;
  setActive: (id: string) => void;
  setActiveSub: (id: string | null) => void;
  // Accepts the protocol fleet shape (permissionMode optional/absent) — the impl defaults permissionMode to bypassPermissions when missing.
  setFleet: (rows: Array<WorkerRow & { archived?: boolean }>) => void;
  beginWorkerDeletion: (id: string) => void;
  completeWorkerDeletion: (id: string) => void;
  failWorkerDeletion: (id: string) => void;
  resetWorkerDeletions: () => void;
  automations: Automation[];
  setAutomations: (automations: Automation[]) => void;
  // Same loaded/loadFailed gate as sessions/fleet, for AutomationPage (audit #14) — no automation-list-specific state existed before.
  automationsLoaded: boolean;
  automationsLoadFailed: boolean;
  setAutomationsLoadFailed: (v: boolean) => void;
  // Sessions source-segment state — held in the store so AutomationPage cross-links can set it from outside.
  sessionFilter: { source: "all" | "ui" | "slack" | "automation"; automationId?: string | null };
  setSessionFilter: (f: Store["sessionFilter"]) => void;
  setRepos: (r: Store["repos"]) => void;
  // repos.list arrival/failure (audit #89): the "no repositories" empty state and CTA wait for a real answer.
  reposLoaded: boolean;
  reposLoadFailed: boolean;
  setReposLoadFailed: (v: boolean) => void;
  setDaemon: (d: Store["daemon"]) => void;
  setDaemonNote: (note: string | null) => void;
  seedHistory: (sid: string, events: Array<{ seq: number; type: string; payload: unknown; createdAt?: string }>) => void;
  seedWorkerHistory: (id: string, events: Array<{ seq: number; type: string; payload: unknown; createdAt?: string }>) => void;
  seedWorkflowRuns: (workerId: string, runs: WorkflowRunSnapshot[]) => void;
  beginWorkflowAgentHistory: (key: string) => void;
  seedWorkflowAgentHistory: (key: string, events: WorkflowAgentHistoryEntry[]) => void;
  failWorkflowAgentHistory: (key: string) => void;
  // Per-conversation history-fetch state (audit #43), keyed by the same session/worker id as logsBySession/workerLogs.
  // Prevents the false "empty conversation" flash while session.history/worker.history is in flight, and turns a
  // swallowed fetch failure into a visible error+retry row instead of a permanently blank pane. seedHistory/seedWorkerHistory
  // (the success path) set loaded=true+failed=false themselves; setHistoryLoaded is also called directly for a freshly
  // created session, which has zero prior turns by construction and shouldn't wait on the round trip to look right.
  historyLoaded: Record<string, boolean>;
  historyLoadFailed: Record<string, boolean>;
  setHistoryLoaded: (id: string, v: boolean) => void;
  setHistoryLoadFailed: (id: string, v: boolean) => void;
  // Optimistic "pending" bubble for a message sent while a worker is busy. Reconciled to committed when the worker.event user echo (clientMsgId) arrives.
  pushWorkerPending: (id: string, item: { clientMsgId: string; text: string; images?: ImageRef[] }) => void;
  // Roll back an optimistic worker bubble whose send was rejected (mid-restore, terminated worker, disconnected).
  dropWorkerPending: (id: string, clientMsgId: string) => void;
  // Add an optimistic pending bubble on the App send path. Transitioned to committed via isEchoUser dedup when the daemon user echo (master.message role=user) arrives.
  pushPending: (sid: string, item: { clientMsgId: string; text: string; images?: ImageRef[] }) => void;
  // Roll back an optimistic master bubble whose session.send was rejected (unknown session, runTurn throw, disconnected).
  dropPending: (sid: string, clientMsgId: string) => void;
}

// DSK-7: Persist per-session overrides to localStorage (kept across reloads) + clean up overrides for sessions that no longer exist.
export const OVERRIDES_KEY = "rookery:overrides";
type Overrides = Record<string, { model?: string; effort?: string; permissionMode?: string }>;
export function loadOverrides(): Overrides {
  try { return JSON.parse(globalThis.localStorage?.getItem(OVERRIDES_KEY) ?? "{}") as Overrides; } catch { return {}; }
}
function saveOverrides(o: Overrides): void {
  try { globalThis.localStorage?.setItem(OVERRIDES_KEY, JSON.stringify(o)); } catch { /* ignore */ }
}

// Reconstruct the current location from the store's flat fields / spread a NavState into flat fields.
const locOf = (s: Store): Location => ({ overlay: s.overlay, showRepos: s.showRepos, sessionId: s.activeSessionId, subId: s.activeWorkerId, repoId: s.repoSettingsId });
// Clear unread on the explicitly navigated-to session/worker (the old setActive/setActiveSub semantics).
const clearUnreadFor = (s: Pick<Store, "sessionAttention" | "attention">, patch: Partial<Location>) => ({
  sessionAttention: patch.sessionId ? { ...s.sessionAttention, [patch.sessionId]: false } : s.sessionAttention,
  attention: patch.subId ? { ...s.attention, [patch.subId]: false } : s.attention,
});
const spreadNav = (nav: NavState) => ({ overlay: nav.loc.overlay, showRepos: nav.loc.showRepos, activeSessionId: nav.loc.sessionId, activeWorkerId: nav.loc.subId, repoSettingsId: nav.loc.repoId, navBack: nav.back, navFwd: nav.forward });

// History remembers both sidebar selections. Drop a deleted destination and
// scrub its inactive selection from surviving locations (including overlays).
function pruneHistory(state: Store, key: "sessionId" | "subId", missing: (id: string) => boolean) {
  const prune = (history: Location[]) => history.flatMap((loc) => {
    const id = loc[key];
    if (!id || !missing(id)) return [loc];
    if (!loc.overlay && loc.showRepos === (key === "subId")) return [];
    return [{ ...loc, [key]: null }];
  });
  return { navBack: prune(state.navBack), navFwd: prune(state.navFwd) };
}

function applyWorkerDeletionState(
  state: Store,
  workerId: string,
  phase: "started" | "completed" | "failed",
): Partial<Store> {
  const base = reduceEvent(state, { type: "worker.deletion", sessionId: "", workerId, phase });
  if (phase === "failed") return base;
  const attention = { ...state.attention };
  delete attention[workerId];
  if (phase !== "completed") return { ...base, attention };
  return { ...base, attention, activeWorkerId: state.activeWorkerId === workerId ? null : state.activeWorkerId,
    ...pruneHistory(state, "subId", (id) => id === workerId) };
}

// Runs a navigation, but when it would change the overlay (leave the current full page) the leave guard decides first.
function guardedMove(get: () => Store, compute: (nav: NavState) => NavState, apply: () => void): void {
  const s = get();
  const next = compute({ loc: locOf(s), back: s.navBack, forward: s.navFwd });
  if (next.loc.overlay === s.overlay) { apply(); return; }
  runGuarded(apply);
}

export const useStore = create<Store>((set, get) => ({
  ...emptyState(),
  setSpeedIntent: (kind, id, speed) => {
    set((s) => kind === "master" ? { sessions: s.sessions.map((row) => row.id === id ? { ...row, speed } : row) }
      : s.fleet[id] ? { fleet: { ...s.fleet, [id]: { ...s.fleet[id], speed } } } : {});
    get().invalidateSpeed(kind, id);
  },
  invalidateSpeed: (kind, id) => set((s) => kind === "master"
    ? { logsBySession: { ...s.logsBySession, [id]: [...(s.logsBySession[id] ?? []), { kind: "speedReset" }] } }
    : { workerLogs: { ...s.workerLogs, [id]: [...(s.workerLogs[id] ?? []), { kind: "speedReset" }] } }),
  sessions: [], activeSessionId: null, activeWorkerId: null, repoSettingsId: null, sessionsLoaded: false, fleetLoaded: false, sessionsLoadFailed: false, fleetLoadFailed: false, repos: [], daemon: "starting",
  historyLoaded: {}, historyLoadFailed: {},
  overlay: null, showRepos: false, navBack: [], navFwd: [],
  // A move that changes the overlay first asks the page's leave guard (Settings with unsaved edits, lib/leave-guard).
  navigate: (patch) => guardedMove(get, (nav) => navGo(nav, patch), () => set((s) => ({ ...spreadNav(navGo({ loc: locOf(s), back: s.navBack, forward: s.navFwd }, patch)), ...clearUnreadFor(s, patch) }))),
  navigateReplace: (patch) => guardedMove(get, (nav) => navReplace(nav, patch), () => set((s) => ({ ...spreadNav(navReplace({ loc: locOf(s), back: s.navBack, forward: s.navFwd }, patch)), ...clearUnreadFor(s, patch) }))),
  goBack: () => guardedMove(get, navBackFn, () => set((s) => spreadNav(navBackFn({ loc: locOf(s), back: s.navBack, forward: s.navFwd })))),
  goForward: () => guardedMove(get, navFwdFn, () => set((s) => spreadNav(navFwdFn({ loc: locOf(s), back: s.navBack, forward: s.navFwd })))),
  restoreLocation: (loc) => set(() => spreadNav(navReset(loc))),
  daemonNote: null,
  slack: "connecting",
  usage: null,
  setUsage: (usage) => set({ usage, usageLoadFailed: false }),
  usageEmpty: false,
  setUsageEmpty: (v) => set({ usageEmpty: v }),
  usageLoadFailed: false,
  setUsageLoadFailed: (v) => set({ usageLoadFailed: v }),
  settings: null,
  setSettings: (settings) => set((s) => {
    const changed = s.settings && (["masterModel", "workerModel", "codexMasterModel", "codexWorkerModel", "masterSpeed", "workerSpeed", "codexMasterSpeed", "codexWorkerSpeed"] as const).some((key) => s.settings?.[key] !== settings[key]);
    const invalidate = (logs: Record<string, LogItem[]>) => Object.fromEntries(Object.entries(logs).map(([id, items]) => [id, [...items, { kind: "speedReset" as const }]]));
    return { settings, settingsLoadFailed: false, ...(changed ? { logsBySession: invalidate(s.logsBySession), workerLogs: invalidate(s.workerLogs) } : {}) };
  }),
  settingsLoadFailed: false,
  setSettingsLoadFailed: (v) => set({ settingsLoadFailed: v }),
  models: [...MODELS], // Initialize with the static fallback (no flicker) → swapped to live when models.list arrives
  setModels: (models) => set({ models: models.length ? models : [...MODELS] }),
  codexModels: null,
  setCodexModels: (codexModels) => set({ codexModels }),
  codexAuthStatus: null,
  setCodexAuthStatus: (codexAuthStatus) => set({ codexAuthStatus }),
  mcpStatus: null,
  setMcpStatus: (mcpStatus) => set({ mcpStatus }),
  integrations: null,
  setIntegrations: (integrations) => set({ integrations, integrationsFailed: false }),
  integrationsFailed: false,
  setIntegrationsFailed: (v) => set({ integrationsFailed: v }),
  authStatus: null,
  setAuthStatus: (authStatus) => set({ authStatus, authStatusFailed: false }),
  authStatusFailed: false,
  setAuthStatusFailed: (v) => set({ authStatusFailed: v }),
  overrides: loadOverrides(),
  setOverride: (sid, patch) => set((s) => {
    const latest = { ...s.overrides, ...loadOverrides() };
    const overrides = { ...latest, [sid]: { ...latest[sid], ...patch } };
    saveOverrides(overrides);
    return { overrides };
  }),
  commands: [],
  setCommands: (commands) => set({ commands }),
  attention: {},
  running: {},
  // Authoritative seed: since session.list is the truth, explicitly set each session's running flag (even bringing a stale true down to false). Restores missed idle on reconnect.
  seedRunningFromSessions: (sessions) => set((s) => { const running = { ...s.running }; for (const x of sessions) running[x.id] = x.status === "running"; return { running }; }),
  sessionAttention: {},
  // Attention-queue dismissal ("본 걸로 침") for tier-2 review items — flips the live unread map instead of a
  // persisted ack, so the same worker/session going unread AGAIN re-surfaces naturally (attention-queue design).
  clearAttention: (workerId) => set((s) => ({ attention: { ...s.attention, [workerId]: false } })),
  clearSessionAttention: (sessionId) => set((s) => ({ sessionAttention: { ...s.sessionAttention, [sessionId]: false } })),
  // requestIds of interaction cards the daemon has announced since the last (re)connect. Reset in App's ws
  // onOpen BEFORE events.subscribe; the daemon's synchronous pending-card replay then repopulates it, so at
  // seed time "not in this set" means the daemon no longer holds that request (expired).
  liveInteractionIds: new Set<string>(),
  resetLiveInteractions: () => set(() => ({ liveInteractionIds: new Set<string>() })),
  // Bumped on every ws (re)connect (App onOpen). pending entries carry the epoch they were created in; the
  // history seed drops pre-reconnect entries — their turn is dead (restart) or their echo will re-render the
  // message anyway when the still-queued turn starts. Prevents the audit-#17 forever-ghost bubble.
  connectionEpoch: 0,
  bumpConnectionEpoch: () => set((s) => ({ connectionEpoch: s.connectionEpoch + 1 })),
  applyEvent: (e) =>
    set((s) => {
      const now = Date.now(); // Live message arrival time (for hover relative time) — an impure boundary, injected as an argument into the pure reduce.
      // The session-label auto-generation event updates the session list (store level) directly (reduce only deals with AppState).
      if (e.type === "session.label") {
        return { sessions: s.sessions.map((x) => (x.id === e.sessionId ? { ...x, label: e.label } : x)) };
      }
      // The SDK pushes a change to the command/skill list → if it's the context currently being viewed, swap the / candidates.
      if (e.type === "commands.changed") {
        return {};
      }
      // Slack status update.
      if (e.type === "slack.status") {
        return { slack: e.status };
      }
      // (busy map retired: the composer's "in progress" is derived by ConversationPane from running ‖ pending. Turn end is when master.status:idle turns running off.)
      // Master turn-in-progress state → running map (live pulse) + unread (if it ends as idle while not being looked at, sessionAttention).
      if (e.type === "master.status") {
        const logsBySession = e.status === "running" ? { ...s.logsBySession, [e.sessionId]: [...(s.logsBySession[e.sessionId] ?? []), { kind: "speedReset" as const }] } : s.logsBySession;
        const running = { ...s.running, [e.sessionId]: e.status === "running" };
        if (e.status === "idle" && e.sessionId !== s.activeSessionId) {
          return { logsBySession, running, sessionAttention: { ...s.sessionAttention, [e.sessionId]: true } };
        }
        if (e.status === "running") return { logsBySession, running, sessionAttention: { ...s.sessionAttention, [e.sessionId]: false } };
        return { running };
      }
      if (e.type === "worker.deletion") {
        return applyWorkerDeletionState(s, e.workerId, e.phase);
      }
      // A worker settled while the user wasn't looking → mark unread (attention). Not marked if being viewed; cleared when running resumes.
      if (e.type === "worker.status") {
        if (!s.fleet[e.workerId] || s.deletingWorkers[e.workerId]) return {};
        const reduced = reduceEvent(s, e, now);
        const base = e.status === "running" ? { ...reduced, workerLogs: { ...reduced.workerLogs, [e.workerId]: [...(reduced.workerLogs[e.workerId] ?? []), { kind: "speedReset" as const }] } } : reduced;
        if (e.workerId === s.activeWorkerId) return base; // The worker currently being viewed isn't unread
        // Settled and worth a look. `stopped` is included because the worker state graph retired `done` from live
        // writes: a natural stream end now lands on `stopped` (+ a notice), so leaving it out meant a finished
        // worker produced no unread dot and no attention-bell entry. `background` is excluded on purpose — the
        // turn ended but the work has not, so there is nothing to review yet.
        if (e.status === "idle" || e.status === "stopped" || e.status === "done" || e.status === "error" || e.status === "failed") {
          return { ...base, attention: { ...s.attention, [e.workerId]: true } };
        }
        if (e.status === "running") return { ...base, attention: { ...s.attention, [e.workerId]: false } };
        return base;
      }
      // Record every interaction card the daemon announces (fresh live card OR events.subscribe replay) so seed
      // time can tell live-from-dead. reduceEvent stays the single log-mutation authority (it dedups by requestId).
      const patch = reduceEvent(s, e, now);
      if (e.type === "interaction.request") return { ...patch, liveInteractionIds: new Set(s.liveInteractionIds).add(e.requestId) };
      return patch;
    }),
  setSessions: (sessions) => set((s) => {
    // Clean up overrides for sessions that no longer exist to prevent unbounded accumulation (DSK-7).
    const ids = new Set(sessions.map((x) => x.id));
    const overrides = Object.fromEntries(Object.entries(s.overrides).filter(([k]) => ids.has(k)));
    if (Object.keys(overrides).length !== Object.keys(s.overrides).length) saveOverrides(overrides);
    // Also clean up unread for deleted sessions (so a tab badge doesn't stay lit).
    const sessionAttention = Object.fromEntries(Object.entries(s.sessionAttention).filter(([k]) => ids.has(k)));
    // Also clean up running for sessions that vanished (A4) — otherwise a deleted/archived running session lingers in the map forever.
    const running = Object.fromEntries(Object.entries(s.running).filter(([k]) => ids.has(k)));
    // Other windows can permanently delete a page while this one is reading it.
    return { sessions, overrides, sessionAttention, running, sessionsLoaded: true, sessionsLoadFailed: false,
      activeSessionId: s.activeSessionId && ids.has(s.activeSessionId) ? s.activeSessionId : null,
      ...pruneHistory(s, "sessionId", (id) => !ids.has(id)),
    };
  }),
  setSessionsLoadFailed: (v) => set({ sessionsLoadFailed: v }),
  // setActive/setActiveSub are thin aliases over navigate (navigate handles clearing unread). Just patch the id.
  setActive: (id) => get().navigate({ sessionId: id }),
  setActiveSub: (id) => get().navigate({ subId: id }),
  beginWorkerDeletion: (id) => set((state) => applyWorkerDeletionState(state, id, "started")),
  completeWorkerDeletion: (id) => set((state) => applyWorkerDeletionState(state, id, "completed")),
  failWorkerDeletion: (id) => set((state) => applyWorkerDeletionState(state, id, "failed")),
  resetWorkerDeletions: () => set({ deletingWorkers: {} }),
  // Clean up unread entries for workers that vanished (so a tab badge doesn't stay lit after delete/discard).
  // Prune vanished workers. Even for those that remain, if the worker can no longer consume a queued message, clear pending (A6: prevent ghost "pending" bubbles for settled workers on reconnect) — preserved only while running/background.
  setFleet: (rows) => set((s) => {
    const visible = rows.filter((row) => !s.deletingWorkers[row.id]);
    const ids = new Set(visible.map((row) => row.id));
    const rowsById = new Map(visible.map((row) => [row.id, row]));
    return {
      fleet: Object.fromEntries(visible.map((row) => [row.id, { ...row, permissionMode: row.permissionMode ?? "bypassPermissions" }])),
      fleetLoaded: true,
      fleetLoadFailed: false,
      attention: Object.fromEntries(Object.entries(s.attention).filter(([id]) => ids.has(id))),
      // `background` counts as retainable: the send is accepted and released at the next turn boundary, so
      // pruning here would erase a live "waiting" bubble before the daemon's deferred echo arrives.
      pendingByWorker: Object.fromEntries(
        Object.entries(s.pendingByWorker).filter(([id]) => {
          const status = rowsById.get(id)?.status;
          return status === "running" || status === "background";
        }),
      ),
    };
  }),
  setFleetLoadFailed: (v) => set({ fleetLoadFailed: v }),
  automations: [], automationsLoaded: false, automationsLoadFailed: false,
  setAutomations: (automations) => set({ automations, automationsLoaded: true, automationsLoadFailed: false }),
  setAutomationsLoadFailed: (v) => set({ automationsLoadFailed: v }),
  sessionFilter: { source: "ui" }, // Default to the isolated view (your own UI sessions) — so externally-driven Slack/automation sessions aren't mixed in by default. If empty, falls back to the first existing source.
  setSessionFilter: (sessionFilter) => set({ sessionFilter }),
  setRepos: (repos) => set({ repos, reposLoaded: true, reposLoadFailed: false }),
  reposLoaded: false,
  reposLoadFailed: false,
  setReposLoadFailed: (v) => set({ reposLoadFailed: v }),
  setDaemon: (daemon) => set({ daemon }),
  setDaemonNote: (daemonNote) => set({ daemonNote }),
  seedHistory: (sid, events) => set((s) => {
    // Fallback reconciliation (audit #17): the live echo is the primary remover, but a lost echo left the
    // bubble forever. The persisted transcript is authoritative — drop entries already committed there, and
    // drop pre-reconnect entries the seed didn't find (dead turn, or a queued echo that will re-render itself).
    const committed = new Set(events.map((ev) => (ev.payload as { clientMsgId?: string }).clientMsgId).filter((c): c is string => typeof c === "string"));
    const pending = (s.pendingBySession[sid] ?? []).filter((p) => !committed.has(p.clientMsgId) && (p.epoch === undefined || p.epoch >= s.connectionEpoch));
    return {
      logsBySession: { ...s.logsBySession, [sid]: seedSessionLog(s.logsBySession[sid], sid, events, s.liveInteractionIds) },
      pendingBySession: { ...s.pendingBySession, [sid]: pending },
      historyLoaded: { ...s.historyLoaded, [sid]: true },
      historyLoadFailed: { ...s.historyLoadFailed, [sid]: false },
    };
  }),
  setHistoryLoaded: (id, v) => set((s) => ({ historyLoaded: { ...s.historyLoaded, [id]: v } })),
  setHistoryLoadFailed: (id, v) => set((s) => ({ historyLoadFailed: { ...s.historyLoadFailed, [id]: v } })),
  pushWorkerPending: (id, item) => set((s) => ({ pendingByWorker: { ...s.pendingByWorker, [id]: [...(s.pendingByWorker[id] ?? []), item] } })),
  // Roll back an optimistic worker bubble whose send was rejected (mid-restore, terminated worker, disconnected).
  dropWorkerPending: (id, clientMsgId) => set((s) => ({ pendingByWorker: { ...s.pendingByWorker, [id]: (s.pendingByWorker[id] ?? []).filter((p) => p.clientMsgId !== clientMsgId) } })),
  pushPending: (sid, item) => set((s) => ({ pendingBySession: { ...s.pendingBySession, [sid]: [...(s.pendingBySession[sid] ?? []), { ...item, epoch: s.connectionEpoch }] } })),
  // Roll back an optimistic master bubble whose session.send was rejected (unknown session, runTurn throw, disconnected).
  dropPending: (sid, clientMsgId) => set((s) => ({ pendingBySession: { ...s.pendingBySession, [sid]: (s.pendingBySession[sid] ?? []).filter((p) => p.clientMsgId !== clientMsgId) } })),
  seedWorkerHistory: (id, events) =>
    set((s) => {
      const replayed = events.reduce<LogItem[]>((log, ev) => applySubEvent(log, ev.payload as WorkerEventData, ev.createdAt ? Date.parse(ev.createdAt) : undefined), []);
      return {
        pendingByWorker: { ...s.pendingByWorker, [id]: (s.pendingByWorker[id] ?? []).filter(p => !replayed.some(item => (item.kind === "message" || item.kind === "failedInput") && item.clientMsgId === p.clientMsgId)) },
        workerLogs: { ...s.workerLogs, [id]: syncWorkflowTools(replayed.map((item) => item.kind === "speed" ? { ...item, historical: true } : item), s.workflows[id]) },
        historyLoaded: { ...s.historyLoaded, [id]: true },
        historyLoadFailed: { ...s.historyLoadFailed, [id]: false },
      };
    }),
  seedWorkflowRuns: (workerId, runs) => set((s) => mergeWorkflowRuns(s, workerId, runs)),
  beginWorkflowAgentHistory: (key) => set((s) => {
    const slash = key.indexOf("/");
    const prefix = slash === -1 ? `${key}/` : key.slice(0, slash + 1);
    const withoutWorker = <T,>(map: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(map).filter(([candidate]) => !candidate.startsWith(prefix)));
    return {
      workflowAgentLogs: withoutWorker(s.workflowAgentLogs),
      workflowAgentHistoryLoading: { ...withoutWorker(s.workflowAgentHistoryLoading), [key]: true },
      workflowAgentHistoryFailed: { ...withoutWorker(s.workflowAgentHistoryFailed), [key]: false },
    };
  }),
  seedWorkflowAgentHistory: (key, events) => set((s) => {
    if (!s.workflowAgentHistoryLoading[key]) return {};
    return {
      workflowAgentLogs: { ...s.workflowAgentLogs, [key]: workflowHistoryLog(events) },
      workflowAgentHistoryLoading: { ...s.workflowAgentHistoryLoading, [key]: false },
      workflowAgentHistoryFailed: { ...s.workflowAgentHistoryFailed, [key]: false },
    };
  }),
  failWorkflowAgentHistory: (key) => set((s) => {
    if (!s.workflowAgentHistoryLoading[key]) return {};
    const workflowAgentLogs = { ...s.workflowAgentLogs };
    delete workflowAgentLogs[key];
    return {
      workflowAgentLogs,
      workflowAgentHistoryLoading: { ...s.workflowAgentHistoryLoading, [key]: false },
      workflowAgentHistoryFailed: { ...s.workflowAgentHistoryFailed, [key]: true },
    };
  }),
}));
