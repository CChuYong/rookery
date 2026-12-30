import { memo, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { isImeComposing, useRovingTabIndex } from "../lib/focus.js";
import { SHORTCUT, isDeleteKey, isMenuKey, isRenameKey, withShortcut } from "../lib/shortcuts.js";
import { ChevronRight, Archive, Pin, Trash2, MoreHorizontal, Folder, Search } from "lucide-react";
import { cn } from "../lib/cn.js";
import { SIDEBAR_ROW, rowState } from "../lib/ui-tokens.js";
import { ContextMenu, type AnchorRect } from "../components/ContextMenu.js";
import { ProviderBadge } from "../components/StatusBadge.js";
import { Collapse } from "../components/Collapse.js";
import { ConfirmDialog } from "../ui/confirm-dialog.js";
import { LoadFailed } from "../ui/load-state.js";
import { SkeletonRows } from "../components/Skeleton.js";
import { baseName } from "../lib/path.js";
import { Segment, type SegmentItem } from "../ui/segment.js";
import { Input, Select } from "../ui/input.js";
import { relativeTime, absoluteDate } from "../lib/relative-time.js";
import { useT, useLocale } from "../i18n/provider.js";
import type { TFunc } from "../i18n/provider.js";
import type { Locale } from "../i18n/types.js";

type Session = { id: string; cwd: string; status: string; lastActivity: string; origin: string; originRef?: string | null; label?: string | null; archived?: boolean; pinned?: boolean; provider?: string };
type SourceKind = "all" | "ui" | "slack" | "automation";
export type SourceFilter = { source: SourceKind; automationId?: string | null };
type AutomationLite = { id: string; name: string };

// Normalize origin into the 3 known sources (unknown values map to ui).
function srcOf(origin: string): Exclude<SourceKind, "all"> {
  return origin === "slack" || origin === "automation" ? origin : "ui";
}

function OriginBadge({ origin }: { origin: string }): JSX.Element {
  const s = srcOf(origin);
  const tone = s === "slack" ? "text-nochg" : s === "automation" ? "text-pr" : "text-faint";
  const label = s === "slack" ? "slack" : s === "automation" ? "auto" : "ui";
  return <span className={cn("shrink-0 text-meta", tone)}>{label}</span>;
}

const SOURCE_LABEL_KEY: Record<SourceKind, string> = {
  all: "sessions.sourceAll", ui: "sessions.sourceUi", slack: "sessions.sourceSlack", automation: "sessions.sourceAutomation",
};

// Source segment (tab-in-tab). Present sources = peer tabs (with counts). 'All' is not a peer but a "show everything",
// so it's a secondary tier item — it sits after a divider + smaller, dimmer text (no count) and outside the
// sliding indicator's tracking, to drop it down one level in the hierarchy (Segment's underline variant, audit #52).
function SourceSegment(p: { sources: Array<Exclude<SourceKind, "all">>; counts: Record<SourceKind, number>; current: SourceKind; onPick: (k: SourceKind) => void; t: TFunc; showCounts: boolean }): JSX.Element {
  const items: Array<SegmentItem<SourceKind>> = [
    // without room for the counts they move into the tab's tooltip rather than pushing a tab out of view
    ...p.sources.map((k) => (p.showCounts
      ? { value: k, label: p.t(SOURCE_LABEL_KEY[k]), count: p.counts[k] }
      : { value: k, label: p.t(SOURCE_LABEL_KEY[k]), title: `${p.t(SOURCE_LABEL_KEY[k])} · ${p.counts[k]}` })),
    { value: "all" as const, label: p.t("sessions.sourceAll"), tier: "secondary" as const },
  ];
  return (
    <Segment
      items={items}
      value={p.current}
      onChange={p.onPick}
      variant="underline"
      className="gap-0.5 overflow-x-auto px-1.5 pb-1.5 pt-1 [scrollbar-width:none]"
      itemClassName="px-1.5"
      indicatorClassName="bottom-0.5"
    />
  );
}

function dayKey(d: Date): string {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}
function dayLabel(d: Date, t: TFunc): string {
  const now = new Date();
  const yest = new Date(now);
  yest.setDate(now.getDate() - 1);
  const k = dayKey(d);
  if (k === dayKey(now)) return t("sessions.today");
  if (k === dayKey(yest)) return t("sessions.yesterday");
  if (d.getFullYear() === now.getFullYear()) return t("sessions.monthDay", { month: d.getMonth() + 1, day: d.getDate() });
  return `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}.`;
}

const byActivityDesc = (a: Session, b: Session): number => (a.lastActivity < b.lastActivity ? 1 : a.lastActivity > b.lastActivity ? -1 : 0);

// Group by last-activity date — newest group on top, and within a group the newest session on top.
function groupByDay(sessions: Session[], t: TFunc): Array<{ key: string; label: string; items: Session[] }> {
  const sorted = [...sessions].sort(byActivityDesc);
  const groups: Array<{ key: string; label: string; items: Session[] }> = [];
  for (const s of sorted) {
    const d = new Date(s.lastActivity);
    const key = dayKey(d);
    let g = groups[groups.length - 1];
    if (!g || g.key !== key) {
      g = { key, label: dayLabel(d, t), items: [] };
      groups.push(g);
    }
    g.items.push(s);
  }
  return groups;
}

// Group by automation (per-automation run history) — the automation with the most recent run on top, and within a group the newest on top.
function groupByAutomation(sessions: Session[], automations: AutomationLite[], t: TFunc): Array<{ ref: string; name: string; items: Session[] }> {
  const byRef = new Map<string, Session[]>();
  for (const s of sessions) {
    const ref = s.originRef ?? "";
    const arr = byRef.get(ref);
    if (arr) arr.push(s);
    else byRef.set(ref, [s]);
  }
  return [...byRef.entries()]
    .map(([ref, items]) => ({
      ref,
      name: automations.find((a) => a.id === ref)?.name ?? t("sessions.deletedAutomation"),
      items: [...items].sort(byActivityDesc),
    }))
    .sort((a, b) => byActivityDesc(a.items[0]!, b.items[0]!));
}

const sessName = (s: Session): string => s.label || baseName(s.cwd) || s.id;
// Same idea as RepoTree's worker filter (shown past 4 live workers); sessions pile up faster, so a higher bar.
const SEARCH_MIN = 8;
// A session has no explicit title → its name fell back to the cwd folder (or id). This is what makes the sidebar a
// wall of identical labels (audit #46, e.g. 'clover-space' x6) when several sessions share a working directory.
const isFallbackNamed = (s: Session): boolean => !s.label;

// Turn last-activity into a label that follows the app locale. Within 7 days, relative time (i18n); beyond that,
// absolute date. Same convention as GitHistory's commitDateLabel / AssistantMessage's timeLabel.
function activityLabel(ts: number, now: number, t: TFunc, locale: Locale): string {
  const rel = relativeTime(ts, now);
  if (!rel) return absoluteDate(ts, now, locale);
  if (rel.unit === "now") return t("relativeTime.justNow");
  if (rel.unit === "m") return t("relativeTime.minutesAgo", { n: rel.value });
  if (rel.unit === "h") return t("relativeTime.hoursAgo", { n: rel.value });
  return t("relativeTime.daysAgo", { n: rel.value });
}

function SessionsImpl(p: {
  sessions: Session[];
  activeId: string | null;
  loaded?: boolean; // session list has arrived from the daemon → only then is an empty list really "no sessions" (avoids the cold-connect false-empty flash)
  loadFailed?: boolean; // the initial fetch was rejected and hasn't succeeded since → show an error+retry row instead of staying blank forever (audit #14)
  onRetry?: () => unknown; // (may return a promise → the Retry button shows progress/failure) re-fires session.list (cleared by the store once it succeeds)
  onSelect: (id: string) => void;
  running?: Record<string, boolean>; // sessions with a master turn in progress → live pulse dot
  attention?: Record<string, boolean>; // sessions whose turn finished while unseen → right-side unread dot
  onRename?: (id: string, label: string) => void;
  onFork?: (id: string) => void; // right-click → fork this session (duplicate context into a new session)
  onArchive?: (id: string, archived: boolean) => void;
  onDelete?: (id: string) => void;
  onPin?: (id: string, pinned: boolean) => void; // pin toggle (hover button)
  automations?: AutomationLite[]; // for resolving automation group header names
  filter?: SourceFilter; // source segment state (external = held by store → set by AutomationPage cross-link)
  onFilter?: (f: SourceFilter) => void;
  compact?: boolean;
}): JSX.Element {
  const t = useT();
  const locale = useLocale();
  const [menu, setMenu] = useState<{ id: string; x: number; y: number; rect?: AnchorRect } | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [confirm, setConfirm] = useState<{ id: string; name: string } | null>(null);
  const [q, setQ] = useState(""); // text filter by session name (audit #118), shown past SEARCH_MIN sessions
  // The whole list is one tab stop (the open session's row), Arrow keys move between rows (audit #107).
  const listRef = useRef<HTMLDivElement | null>(null);
  const roving = useRovingTabIndex(listRef);
  const refocusRow = useRef<string | null>(null);
  useLayoutEffect(() => {
    const id = refocusRow.current;
    if (renaming || !id) return;
    refocusRow.current = null;
    Array.from(listRef.current?.querySelectorAll<HTMLElement>("[data-roving-item]") ?? []).find((el) => el.dataset.rowId === id)?.focus();
  }, [renaming]);
  // After a delete confirm closes, the row that opened it may already be gone: land on the list's stop, not <body>.
  const closeConfirm = (): void => {
    setConfirm(null);
    setTimeout(() => { if (!document.activeElement || document.activeElement === document.body) roving.focusStop(); }, 0);
  };
  const [scrolled, setScrolled] = useState(false); // when not at the top, show a fade/blur below the header (scroll shadow)
  // List-arrival animation: seed with the sessions present at first non-empty load; only sessions that appear AFTER that
  // rise-in (avoids a flash-storm of the whole list on cold load / reconnect). Mirrors RepoTree/GitChanges.
  const seedRef = useRef<Set<string> | null>(null);
  if (seedRef.current === null && p.sessions.length > 0) seedRef.current = new Set(p.sessions.map((x) => x.id));
  const isFreshSession = (id: string): boolean => seedRef.current !== null && !seedRef.current.has(id);

  const filter = p.filter ?? { source: "all" as SourceKind };
  const active = p.sessions.filter((s) => !s.archived);

  // Source counts + present sources (to decide whether to show the segment).
  const counts: Record<SourceKind, number> = { all: active.length, ui: 0, slack: 0, automation: 0 };
  for (const s of active) counts[srcOf(s.origin)]++;
  const presentSources = (["ui", "slack", "automation"] as Array<Exclude<SourceKind, "all">>).filter((k) => counts[k] > 0);

  // The source tabs (UI / Slack / Automation / All + counts) do not always fit the sidebar width. Rather than let the
  // row scroll sideways and hide a tab, step down: full → labels only (counts move to the tooltip) → the select the
  // compact sidebar uses. The width each step needed is remembered so the row steps back up when there is room again.
  const segWrapRef = useRef<HTMLDivElement | null>(null);
  const segNeedRef = useRef({ full: 0, labels: 0 });
  const segmentContent = `${locale}:${counts.ui}:${counts.slack}:${counts.automation}:${!!p.compact}`;
  const segContentRef = useRef(segmentContent);
  const [segMode, setSegMode] = useState<"full" | "labels" | "select">("full");
  const segOverflow = segMode === "select";
  useLayoutEffect(() => {
    const wrap = segWrapRef.current;
    if (!wrap || p.compact) return;
    // Counts, source availability and translated labels change intrinsic widths.
    // Re-measure from the full layout instead of retaining stale fallback thresholds.
    if (segContentRef.current !== segmentContent) {
      segContentRef.current = segmentContent;
      segNeedRef.current = { full: 0, labels: 0 };
      if (segMode !== "full") { setSegMode("full"); return; }
    }
    const measure = (): void => {
      const list = wrap.querySelector<HTMLElement>('[role="tablist"]');
      const need = segNeedRef.current;
      if (list && list.scrollWidth > list.clientWidth + 1) {
        if (segMode === "full") { need.full = list.scrollWidth; setSegMode("labels"); }
        else if (segMode === "labels") { need.labels = list.scrollWidth; setSegMode("select"); }
      } else if (segMode === "select" && need.labels > 0 && wrap.clientWidth >= need.labels) {
        setSegMode("labels");
      } else if (segMode === "labels" && need.full > 0 && wrap.clientWidth >= need.full) {
        setSegMode("full");
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [segMode, segmentContent, p.compact]);

  // If the desired source is empty (e.g. default ui but there are no ui sessions), fall back to the first present source → so an empty tab isn't shown by default.
  const effectiveSource: SourceKind =
    filter.source === "all" ? "all"
    : presentSources.includes(filter.source as Exclude<SourceKind, "all">) ? filter.source
    : (presentSources[0] ?? "all");
  // Only show the segment when there are 2 or more sources (nothing to split if there's only one).
  const showSegment = presentSources.length > 1;

  const sourceFiltered = effectiveSource === "all" ? active : active.filter((s) => srcOf(s.origin) === effectiveSource);
  // automationId focus (cross-link): only that automation's sessions.
  const focusedAuto = effectiveSource === "automation" && filter.automationId;
  const autoFiltered = focusedAuto ? sourceFiltered.filter((s) => s.originRef === filter.automationId) : sourceFiltered;
  const showSearch = active.length > SEARCH_MIN;
  const query = showSearch ? q.trim().toLowerCase() : "";
  const filtered = query ? autoFiltered.filter((s) => sessName(s).toLowerCase().includes(query)) : autoFiltered;
  // The session you're currently viewing must never disappear from the sidebar just because the source filter (or
  // automation focus) would otherwise exclude it (audit #21) — otherwise there's no location highlight anywhere.
  const activeSession = p.activeId ? active.find((s) => s.id === p.activeId) : undefined;
  const visible = activeSession && !filtered.some((s) => s.id === p.activeId) ? [...filtered, activeSession] : filtered;
  // Pinned sessions go into the top 'Pinned' section (within the current source view). The rest stay in the existing groups (date/automation).
  const pinnedItems = [...visible.filter((s) => s.pinned)].sort(byActivityDesc);
  const rest = visible.filter((s) => !s.pinned);

  // The text filter applies to the archive too (review m5).
  const archived = p.sessions.filter((s) => s.archived && (effectiveSource === "all" || srcOf(s.origin) === effectiveSource) && (!query || sessName(s).toLowerCase().includes(query)));

  // Keyboard paths for the row's mouse actions (audit #107): with the row actions out of the tab order, the row itself
  // takes F2 (rename), Delete / Cmd+Backspace (delete…) and Shift+F10 / the Menu key (the same menu as '⋯').
  const rowKeys = (e: ReactKeyboardEvent<HTMLButtonElement>, s: Session, name: string): void => {
    if (isMenuKey(e)) {
      e.preventDefault();
      const r = e.currentTarget.getBoundingClientRect();
      setMenu({ id: s.id, x: r.left + 12, y: r.bottom, rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right } });
    } else if (isRenameKey(e) && p.onRename) {
      e.preventDefault();
      setRenaming({ id: s.id, value: name });
    } else if (isDeleteKey(e) && p.onDelete) {
      e.preventDefault();
      setConfirm({ id: s.id, name });
    }
  };

  const Row = (s: Session): JSX.Element => {
    const name = sessName(s);
    const isActive = s.id === p.activeId;
    // Only rows without an explicit title get the disambiguating subline — a real title is already distinguishing.
    const fallbackNamed = isFallbackNamed(s);
    const folder = baseName(s.cwd);
    if (renaming?.id === s.id) {
      return (
        <div key={s.id} className="px-1 py-1">
          <Input
            size="sm"
            autoFocus
            value={renaming.value}
            onChange={(e) => setRenaming({ id: s.id, value: e.target.value })}
            aria-label={t("sessions.renameLabel", { name })}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return; // the Enter that commits a Korean syllable must not also commit the rename (audit #76)
              // A keyboard rename (Enter/Escape) puts focus back on the row; Escape is claimed so it doesn't also close the page.
              if (e.key === "Enter") { refocusRow.current = s.id; p.onRename?.(s.id, renaming.value.trim() || name); setRenaming(null); }
              else if (e.key === "Escape") { e.preventDefault(); refocusRow.current = s.id; setRenaming(null); }
            }}
            onBlur={() => { p.onRename?.(s.id, renaming.value.trim() || name); setRenaming(null); }}
            className="w-full"
          />
        </div>
      );
    }
    return (
      <div key={s.id} className={cn("group relative", isFreshSession(s.id) && "rise-in")}>
        <button
          data-roving-item
          data-row-id={s.id}
          aria-current={isActive ? "page" : undefined}
          aria-keyshortcuts={`${SHORTCUT.menu.aria} ${p.onRename ? SHORTCUT.rename.aria : ""} ${p.onDelete ? SHORTCUT.delete.aria() : ""}`.trim()}
          onClick={() => p.onSelect(s.id)}
          onContextMenu={(e) => { e.preventDefault(); setMenu({ id: s.id, x: e.clientX, y: e.clientY }); }}
          onKeyDown={(e) => rowKeys(e, s, name)}
          className={cn(
            // Row geometry + selection come from lib/ui-tokens.ts, shared with RepoTree.tsx (audit #76 #109).
            SIDEBAR_ROW,
            "items-center gap-1.5 text-body",
            // The hover actions are absolutely positioned over the row's right edge: reserve their width while they show,
            // so the title truncates under them instead of being painted over.
            "group-hover:pr-[4.75rem] group-focus-within:pr-[4.75rem]",
            // Selected = the shared neutral lift (no accent; a running/attention state has its own dot along the row).
            rowState(isActive),
          )}
        >
          {/* master turn in progress = live pulse (same signature as the worker tree) */}
          {p.running?.[s.id] && <span title={t("sessions.workingDot")} className="h-1.5 w-1.5 shrink-0 rounded-full bg-run led-live" />}
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className={cn("truncate", p.attention?.[s.id] && !isActive && "font-medium text-fg")}>{name}</span>
            {/* Two-line row (T3-style): the second line carries context in the meta size. A titled session shows the
                repo folder it works in; a fallback-named row (its name already IS the folder) shows its relative time
                instead, which breaks the wall of identical folder-name labels (audit #46). */}
            {fallbackNamed ? (
              <span className="truncate text-meta leading-tight text-faint">{activityLabel(new Date(s.lastActivity).getTime(), Date.now(), t, locale)}</span>
            ) : folder && folder !== name ? (
              // the folder line is skipped when the title already says the same thing
              <span className="flex min-w-0 items-center gap-1 text-meta leading-tight text-faint">
                <Folder size={12} className="shrink-0" aria-hidden /><span className="truncate">{folder}</span>
              </span>
            ) : null}
          </span>
          {/* right-side indicators (badge/unread) yield space to the action buttons on hover. Provider badge shows in every
              view (codex-only; a mixed claude/codex list must be scannable at a glance); the origin badge only in 'All'. */}
          {s.provider === "codex" && <span className="shrink-0 transition-opacity group-hover:opacity-0 group-focus-within:opacity-0"><ProviderBadge provider={s.provider} /></span>}
          {effectiveSource === "all" && <span className="shrink-0 transition-opacity group-hover:opacity-0 group-focus-within:opacity-0"><OriginBadge origin={s.origin} /></span>}
          {/* unread = a neutral dot (its own channel, audit #100) — the blue dot means "working", on the left */}
          {p.attention?.[s.id] && !isActive && <span title={t("sessions.unreadDot")} className="dot-pop h-2 w-2 shrink-0 rounded-full bg-fg-dim transition-opacity group-hover:opacity-0 group-focus-within:opacity-0" />}
        </button>
        {/* hover actions (Pin / More / delete) — a 'sibling' of the main button (no nested buttons), absolutely positioned on the right. Shown only on group-hover/focus.
            The '⋯' opens the SAME right-click menu, but reachable by left-click/Enter (audit #45: the menu was previously right-click-only, and macOS has no
            context-menu key for keyboard users). It's always rendered (unlike Pin/Delete) since it also carries Rename/Fork/Archive. */}
        <div className="absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
          {p.onPin && (
            <button
              tabIndex={-1}
              title={s.pinned ? t("sessions.unpin") : t("sessions.pin")}
              aria-label={t(s.pinned ? "sessions.unpinNamed" : "sessions.pinNamed", { name })}
              onClick={(e) => { e.stopPropagation(); p.onPin!(s.id, !s.pinned); }}
              className={cn("rounded p-1 hover:bg-line/60", s.pinned ? "text-accent" : "text-muted hover:text-fg-dim")}
            >
              <Pin size={14} className={s.pinned ? "fill-current" : ""} />
            </button>
          )}
          {p.onDelete && (
            <button
              tabIndex={-1}
              title={t("common.delete")}
              aria-label={t("sessions.deleteNamed", { name })}
              onClick={(e) => { e.stopPropagation(); setConfirm({ id: s.id, name }); }}
              className="rounded p-1 text-muted hover:bg-line/60 hover:text-fail"
            >
              <Trash2 size={14} />
            </button>
          )}
          <button
            tabIndex={-1}
            title={withShortcut(t("common.moreActions"), SHORTCUT.menu.label())}
            aria-label={t("common.moreActionsFor", { name })}
            aria-haspopup="menu"
            onClick={(e) => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); setMenu({ id: s.id, x: r.left, y: r.bottom + 4, rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right } }); }}
            className="rounded p-1 text-muted opacity-0 transition-opacity hover:bg-line/60 hover:text-fg-dim group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
          >
            <MoreHorizontal size={14} />
          </button>
        </div>
      </div>
    );
  };

  const menuSession = menu ? p.sessions.find((x) => x.id === menu.id) : undefined;

  return (
    <div ref={listRef} className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-x-hidden overflow-y-auto" onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 2)}>
      {/* sticky header — the tab area is opaque (nothing shows through), and the thin frosted fade below it appears naturally only 'when not at the top'. */}
      {showSegment && (
        <div ref={segWrapRef} className="sticky top-0 z-10 bg-sunk">
          {p.compact || segOverflow ? (
            <Select
              size="xs"
              aria-label={t("sessions.sourceFilter")}
              className="mx-1 my-1 w-[calc(100%-0.5rem)] text-fg-dim"
              value={effectiveSource}
              onChange={(e) => p.onFilter?.({ source: e.target.value as SourceKind })}
            >
              {presentSources.map((kind) => (
                <option key={kind} value={kind}>{t(SOURCE_LABEL_KEY[kind])} · {counts[kind]}</option>
              ))}
              <option value="all">{t("sessions.sourceAll")} · {counts.all}</option>
            </Select>
          ) : (
            <SourceSegment sources={presentSources} counts={counts} current={effectiveSource} onPick={(k) => p.onFilter?.({ source: k })} t={t} showCounts={segMode === "full"} />
          )}
          <div className={cn("pointer-events-none absolute inset-x-0 top-full h-2.5 bg-gradient-to-b from-sunk to-transparent transition-opacity duration-200", scrolled ? "opacity-100" : "opacity-0")} />
        </div>
      )}

      {!(p.loaded ?? true) && p.loadFailed ? (
        <LoadFailed message={t("sessions.loadFailed")} onRetry={() => p.onRetry?.()} />
      ) : !(p.loaded ?? true) ? (
        <SkeletonRows rows={4} className="px-2" />
      ) : (
        (p.loaded ?? true) && p.sessions.length === 0 && <div className="px-2 py-3 text-ui leading-relaxed text-muted">{t("sessions.empty")}</div>
      )}

      {showSearch && (
        <div className="mx-1 mb-1 mt-0.5 flex items-center gap-1.5 rounded-md border border-line bg-ink/40 px-2 py-1 transition-colors focus-within:border-accent/50">
          <Search size={12} className="shrink-0 text-muted" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("sessions.filterPlaceholder")} aria-label={t("sessions.filterPlaceholder")} className="min-w-0 flex-1 bg-transparent text-meta text-fg-dim placeholder:text-muted focus:outline-none" />
        </div>
      )}
      {/* not while the open session is still listed (it's kept visible on purpose) or archived sessions match — review m5 */}
      {query && visible.length === 0 && archived.length === 0 && <div className="px-2 py-3 text-ui text-muted">{t("sessions.noMatches")}</div>}

      {pinnedItems.length > 0 && (
        <div>
          <div className="flex items-center gap-1.5 px-2.5 pb-1 pt-2.5 text-meta font-medium text-faint">
            <Pin size={12} className="shrink-0 fill-current opacity-70" />
            <span>{t("sessions.pinnedSection")}</span>
          </div>
          {pinnedItems.map(Row)}
        </div>
      )}

      {effectiveSource === "automation" ? (
        <>
          {focusedAuto && (
            <button onClick={() => p.onFilter?.({ source: "automation" })} className="px-2.5 pb-1 pt-1.5 text-left text-meta text-muted hover:text-fg-dim">
              {t("sessions.allAutomations")}
            </button>
          )}
          {groupByAutomation(rest, p.automations ?? [], t).map((g) => (
            <div key={g.ref}>
              <div className="flex items-center gap-1.5 px-2.5 pb-1 pt-2.5 text-meta font-medium text-faint">
                <span className="min-w-0 truncate">{g.name}</span>
                <span className="shrink-0 text-faint/70">{t("sessions.runs", { count: g.items.length })}</span>
              </div>
              {g.items.map(Row)}
            </div>
          ))}
        </>
      ) : (
        groupByDay(rest, t).map((g) => (
          <div key={g.key}>
            <div className="px-2.5 pb-1 pt-2.5 text-meta font-medium text-faint">{g.label}</div>
            {g.items.map(Row)}
          </div>
        ))
      )}

      {archived.length > 0 && <ArchivedSection items={archived} render={Row} />}

      {menu && menuSession && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          anchorRect={menu.rect}
          onClose={() => setMenu(null)}
          items={[
            // Pin is in the menu too: the hover Pin button is out of the tab order, so this is its keyboard path.
            ...(p.onPin ? [{ label: menuSession.pinned ? t("sessions.unpin") : t("sessions.pin"), onClick: () => p.onPin!(menu.id, !menuSession.pinned) }] : []),
            { label: t("sessions.rename"), shortcut: { label: SHORTCUT.rename.label(), aria: SHORTCUT.rename.aria }, onClick: () => setRenaming({ id: menu.id, value: sessName(menuSession) }) },
            { label: t("app.openInNewWindow"), onClick: () => window.rookery.win.open({ kind: "session", id: menu.id }) },
            { label: t("sessions.fork"), onClick: () => p.onFork?.(menu.id) },
            { label: menuSession.archived ? t("sessions.unarchive") : t("sessions.archive"), onClick: () => p.onArchive?.(menu.id, !menuSession.archived) },
            { label: t("sessions.deleteEllipsis"), danger: true, shortcut: { label: SHORTCUT.delete.label(), aria: SHORTCUT.delete.aria() }, onClick: () => setConfirm({ id: menu.id, name: sessName(menuSession) }) },
          ]}
        />
      )}

      {confirm && (
        <ConfirmDialog
          title={t("sessions.deleteTitle")}
          body={t("sessions.deleteBody", { name: confirm.name })}
          confirmLabel={t("common.delete")}
          variant="danger"
          onCancel={closeConfirm}
          onConfirm={() => p.onDelete?.(confirm.id)}
        />
      )}
    </div>
  );
}

export const Sessions = memo(SessionsImpl);
Sessions.displayName = "Sessions";

function ArchivedSection({ items, render }: { items: Session[]; render: (s: Session) => JSX.Element }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-1">
      <button onClick={() => setOpen((v) => !v)} aria-expanded={open} className="flex w-full items-center gap-1.5 px-2.5 pb-1 pt-2 text-meta font-medium text-faint hover:text-fg-dim">
        <ChevronRight size={12} className={cn("transition-transform duration-200 ease-out motion-reduce:transition-none", open && "rotate-90")} />
        <Archive size={12} /> {t("sessions.archivedSection", { count: items.length })}
      </button>
      <Collapse open={open}><div className="opacity-80">{items.map(render)}</div></Collapse>
    </div>
  );
}
