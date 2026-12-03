/**
 * One open actions menu at a time across the sidebar.
 *
 * SessionList shares one open menu across folders, sessions and archive rows.
 * Standalone cards keep local state. The pointer point and opener preserve
 * placement and keyboard focus across portal mounting.
 */
import React from "react";

export type SessionMenuSource = "trigger" | "hover" | "contextmenu" | "keyboard";

export interface SessionMenuState {
  /** Folder, session or archived-row key. */
  menuFor: string | null;
  source?: SessionMenuSource;
  /** Viewport pointer position for a right-click open. */
  point?: { x: number; y: number };
  /** Element that had focus when the menu opened (non-hover opens). */
  opener?: HTMLElement | null;
}

export interface SessionMenuScope {
  state: SessionMenuState;
  setState: (next: SessionMenuState) => void;
}

export const SessionMenuScopeContext = React.createContext<SessionMenuScope | null>(null);

export const sessionScopeKey = (sessionId: string) => `session:${sessionId}`;

export function isContextMenuKey(event: React.KeyboardEvent): boolean {
  return event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
}

export function rowMenuPoint(row: HTMLElement) {
  const { left, bottom } = row.getBoundingClientRect();
  return { x: left + 8, y: bottom };
}

/** Touch users hold the row; movement cancels the hold so scrolling stays native. */
export function useSidebarLongPress(onOpen: (point: { x: number; y: number }) => void, enabled = true) {
  const pending = React.useRef<{ timer: number; x: number; y: number } | null>(null);
  const opened = React.useRef(false);
  const cancel = React.useCallback(() => {
    if (pending.current) window.clearTimeout(pending.current.timer);
    pending.current = null;
  }, []);
  React.useEffect(() => cancel, [cancel]);

  return {
    onPointerDown(event: React.PointerEvent<HTMLElement>) {
      cancel();
      opened.current = false;
      if (!enabled || event.pointerType !== "touch" || !event.isPrimary) return;
      if ((event.target as Element).closest("[data-sidebar-drag-handle], input, textarea, [contenteditable='true']")) return;
      const { clientX: x, clientY: y } = event;
      const timer = window.setTimeout(() => {
        pending.current = null;
        opened.current = true;
        onOpen({ x, y });
      }, 450);
      pending.current = { x, y, timer };
    },
    onPointerMove(event: React.PointerEvent<HTMLElement>) {
      const start = pending.current;
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel,
    onClickCapture(event: React.MouseEvent<HTMLElement>) {
      if (!opened.current) return;
      opened.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}

/** The `SessionList`-owned scope when present, else a private local one. */
export function useSessionMenuScope(): SessionMenuScope {
  const shared = React.useContext(SessionMenuScopeContext);
  const [local, setLocal] = React.useState<SessionMenuState>({ menuFor: null });
  return React.useMemo(
    () => shared ?? { state: local, setState: setLocal },
    [shared, local],
  );
}
