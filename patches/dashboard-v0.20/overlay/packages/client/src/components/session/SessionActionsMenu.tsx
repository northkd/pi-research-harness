/**
 * The sidebar opens the shared panel from a row. Standalone cards keep the
 * edge trigger and prefetch its code-split panel on hover or focus.
 */
import { LayerPortal } from "@blackbelt-technology/pi-dashboard-client-utils/LayerPortal";
import type { ArchivedSessionSummary } from "@blackbelt-technology/pi-dashboard-shared/browser-protocol.js";
import type { DashboardSession } from "@blackbelt-technology/pi-dashboard-shared/types.js";
import React, { Suspense } from "react";
import { t as i18nT } from "../../lib/i18n/i18n.js";
import type { SessionMenuCtx, SessionMenuGroup } from "../../lib/session/session-menu-items.js";
import type { SessionMenuSource } from "../../lib/state/SessionMenuScopeContext.js";
import { LazySessionActionsPanel, prefetchSessionActionsPanel } from "./lazy-session-menu.js";

export interface SessionMenuOpenRequest {
  source: SessionMenuSource;
  point?: { x: number; y: number };
  opener?: HTMLElement | null;
}

interface Props {
  session: DashboardSession | ArchivedSessionSummary;
  /** Pre-derived groups (tests). The card passes `ctx` instead. */
  groups?: SessionMenuGroup[];
  /** The card's menu context; the lazily loaded panel derives the groups from it while open. */
  ctx?: SessionMenuCtx;
  open: boolean;
  /** How the open menu was opened (`hover` never moves focus). */
  source?: SessionMenuSource;
  /** Pointer position for a right-click open. */
  point?: { x: number; y: number };
  /** Element that had focus when the menu opened; Escape returns to it. */
  opener?: HTMLElement | null;
  /** The card element the flyout is anchored to. */
  cardRef: React.RefObject<HTMLElement | null>;
  /** Open (with how) or close. */
  onOpenChange: (open: boolean, request?: SessionMenuOpenRequest) => void;
  /** Detached per-card container holding the action-bar slot output (D7). */
  pluginContainer?: HTMLElement | null;
  /** Sidebar rows open the menu directly with pointer or keyboard. */
  showTrigger?: boolean;
  infoExtra?: React.ReactNode;
}

function focusRegion(): void {
  const region = document.querySelector<HTMLElement>("[data-session-list-region]");
  region?.focus({ preventScroll: true });
}

export function SessionActionsMenu({ session, groups, ctx, open, source, point, opener, cardRef, onOpenChange, pluginContainer, showTrigger = true, infoExtra }: Props) {
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const panelRef = React.useRef<HTMLDivElement>(null);
  const label = i18nT("sessionMenu.sessionActions", undefined, "Session actions");

  /** Return focus to the opener, falling back to the trigger. */
  const restoreFocus = React.useCallback(() => {
    const target = opener && document.contains(opener) ? opener : triggerRef.current ?? cardRef.current;
    target?.focus({ preventScroll: true });
  }, [opener, cardRef]);

  const close = React.useCallback(
    (restore: boolean) => {
      onOpenChange(false);
      if (restore) restoreFocus();
    },
    [onOpenChange, restoreFocus],
  );

  // The card unmounting under an open menu (archived elsewhere, filtered out,
  // folder collapsed) must not strand focus on <body>. Layout-effect cleanup runs
  // BEFORE React removes the host nodes, so `activeElement` is still readable.
  React.useLayoutEffect(
    () => () => {
      const a = document.activeElement;
      const inside = a != null && (panelRef.current?.contains(a) || cardRef.current?.contains(a));
      if (inside) focusRegion();
    },
    [cardRef],
  );

  const panel = open && (
    <LayerPortal>
      <Suspense fallback={null}>
        <LazySessionActionsPanel
          session={session}
          panelRef={panelRef}
          triggerRef={triggerRef}
          cardRef={cardRef}
          groups={groups}
          ctx={ctx}
          source={source}
          point={point}
          close={close}
          pluginContainer={pluginContainer}
          label={label}
          showInfo={!showTrigger}
          infoExtra={infoExtra}
        />
      </Suspense>
    </LayerPortal>
  );
  if (!showTrigger) return panel || null;

  return (
    <span className="card-edge-trigger absolute right-[-6px] top-1/2 -translate-y-1/2">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={label}
        data-testid={`session-actions-trigger-${session.id}`}
        onPointerEnter={prefetchSessionActionsPanel}
        onFocus={prefetchSessionActionsPanel}
        onClick={(e) => {
          e.stopPropagation();
          // A click on a hover-opened menu pins it (the dwell often fires just
          // before the click lands); a click-opened menu toggles closed.
          if (open && source !== "hover") onOpenChange(false);
          else onOpenChange(true, { source: "trigger", opener: triggerRef.current });
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && open) {
            e.stopPropagation();
            close(true);
          }
        }}
        className="focus-ring relative inline-flex items-center justify-center flex-shrink-0 w-[13px] h-[26px] rounded-lg bg-[var(--bg-primary)] border border-[var(--border-subtle)] text-[var(--text-tertiary)] group-hover/card:text-[var(--text-secondary)] group-hover/card:border-[var(--border-primary)] focus-visible:text-[var(--text-secondary)] focus-visible:border-[var(--border-primary)] aria-expanded:text-[var(--text-secondary)] aria-expanded:border-[var(--border-primary)] hover:bg-[var(--bg-hover)] before:content-[''] before:absolute before:top-0 before:bottom-0 before:right-0 before:w-[24px]"
      >
        <svg width="3" height="13" viewBox="0 0 3 13" fill="currentColor" aria-hidden="true" focusable="false">
          <circle cx="1.5" cy="1.5" r="1.5" />
          <circle cx="1.5" cy="6.5" r="1.5" />
          <circle cx="1.5" cy="11.5" r="1.5" />
        </svg>
      </button>
      {panel}
    </span>
  );
}
