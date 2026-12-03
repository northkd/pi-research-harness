/**
 * Lightweight row for an archived session inside a folder's `Archive (N)`
 * fold or an `Archive matches` search section.
 *
 * NOT a SessionCard: no drag grip, no shadow, no live-status machinery —
 * just name + ended date + restore/delete actions. The row's session is
 * NEVER added to the live `sessions` Map; clicking opens it read-only
 * (`/session/<id>?archived=1`, transcript loaded on demand server-side).
 *
 * See change: archive-sessions-lazy-load.
 */
import { Icon } from "@mdi/react";
import { mdiDeleteOutline, mdiLinkVariant, mdiOpenInNew, mdiRestore } from "@mdi/js";
import { useId, useRef, useState } from "react";
import { Confirm } from "@blackbelt-technology/pi-dashboard-client-utils/Confirm";
import type { ArchivedSessionSummary } from "@blackbelt-technology/pi-dashboard-shared/browser-protocol.js";
import { isResWorkflowServiceSession } from "@blackbelt-technology/pi-dashboard-shared/res-workflow.js";
import { t as i18nT, useI18n } from "../../lib/i18n/i18n.js";
import { deleteArchivedSession } from "../../lib/api/archived-sessions-api.js";
import { isContextMenuKey, rowMenuPoint, useSessionMenuScope, useSidebarLongPress } from "../../lib/state/SessionMenuScopeContext.js";
import { formatRelativeTime } from "../../lib/util/format.js";
import { ResWorkflowJoinButton, ResWorkflowMemberBadge, ResWorkflowMembershipError, useResWorkflowMembership } from "../research/ResWorkflowMembership.js";
import { SessionActionsMenu } from "./SessionActionsMenu.js";
import "./session-navigation.css";

interface Props {
  item: ArchivedSessionSummary;
  onRestore: (id: string) => void;
  /** Called after a successful DELETE so the caller can drop cached rows. */
  onDeleted?: (id: string) => void;
  onOpen: (id: string) => void;
  connectionGeneration?: number;
  onJoined?: (id: string, membership: NonNullable<ArchivedSessionSummary["resWorkflow"]>) => void;
  /** Sidebar rows also mirror the currently open archived transcript. */
  selected?: boolean;
  sidebar?: boolean;
}

function formatEnded(at: number): string {
  return new Date(at).toLocaleDateString();
}

export function ArchivedSessionRow({ item, onRestore, onDeleted, onOpen, connectionGeneration = 0, onJoined, selected, sidebar = false }: Props) {
  const { t } = useI18n();
  const researchMembership = useResWorkflowMembership(item, connectionGeneration, onJoined);
  const [deleting, setDeleting] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const rowRef = useRef<HTMLButtonElement>(null);
  const menuFor = `archived:${useId()}`;
  const { state, setState } = useSessionMenuScope();
  const menuOpen = state.menuFor === menuFor;
  const openAt = (point: { x: number; y: number }) => {
    setState({ menuFor, source: "contextmenu", opener: rowRef.current, point });
  };
  const longPress = useSidebarLongPress(openAt, sidebar);

  const displayName = item.name || item.firstMessage || item.cwd;
  const canJoin = !item.originDeviceId && !isResWorkflowServiceSession(item);

  return (
    <>
      {sidebar ? (
        <>
          <button
            ref={rowRef}
            {...longPress}
            type="button"
            className="session-nav-card session-nav-archived-row"
            data-testid="archived-session-row"
            data-archived-id={item.id}
            title={displayName}
            aria-current={selected ? "true" : undefined}
            aria-haspopup="menu"
            aria-keyshortcuts="Shift+F10"
            onClick={() => onOpen(item.id)}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              openAt({ x: event.clientX, y: event.clientY });
            }}
            onKeyDown={(event) => {
              if (!isContextMenuKey(event)) return;
              event.preventDefault();
              event.stopPropagation();
              setState({ menuFor, source: "keyboard", opener: event.currentTarget, point: rowMenuPoint(event.currentTarget) });
            }}
          >
            <span className="session-nav-status">
              <span className="session-nav-status-dot" data-status="ended" role="img" aria-label={t("session.archived", undefined, "Archived")} />
            </span>
            <span className="session-nav-card-title">{displayName}</span>
            <span className="ml-auto shrink-0 font-mono text-[11px] text-[var(--text-tertiary)]" title={formatEnded(item.endedAt)}>
              {formatRelativeTime(Date.now() - item.endedAt)}
            </span>
          </button>
          <SessionActionsMenu
            session={item}
            showTrigger={false}
            open={menuOpen}
            source={state.source}
            point={state.point}
            opener={state.opener}
            cardRef={rowRef}
            onOpenChange={() => setState({ menuFor: null })}
            infoExtra={<>
              <ResWorkflowMemberBadge membership={researchMembership.membership} />
              <ResWorkflowMembershipError error={researchMembership.error} />
            </>}
            groups={[{
              id: "session",
              title: t("session.archived", undefined, "Archived"),
              items: [
                { id: "open-archived", icon: mdiOpenInNew, label: t("sessionMenu.openTranscript", undefined, "Open transcript"), onSelect: () => onOpen(item.id) },
                { id: "restore", testId: "session-unarchive-btn", icon: mdiRestore, label: t("session.restoreSession", undefined, "Restore session"), tone: "go", onSelect: () => onRestore(item.id) },
                { id: "delete-archived", testId: "archived-delete-btn", icon: mdiDeleteOutline, label: t("session.deleteArchivedTitle", undefined, "Delete archived session?"), tone: "danger", disabled: deleting, onSelect: () => setConfirmOpen(true) },
                ...(canJoin && !researchMembership.membership ? [{
                  id: "join-res-workflow", icon: mdiLinkVariant, label: t("research.joinResWorkflow", undefined, "Join res-workflow"),
                  disabled: researchMembership.joining, onSelect: () => { void researchMembership.join(); },
                }] : []),
              ],
            }]}
          />
        </>
      ) : <div
        // Read-only open on row click; action buttons stopPropagation.
        onClick={() => onOpen(item.id)}
        className="session-nav-archived-row flex flex-wrap items-center gap-x-2 gap-y-1 px-2 py-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
        data-testid="archived-session-row"
        data-archived-id={item.id}
        title={displayName}
      >
        <span
          className="flex-shrink-0 rounded-full bg-[var(--bg-secondary)] border border-[var(--border-secondary)] text-[9px] px-1.5 py-px text-[var(--text-tertiary)] uppercase tracking-wide"
        >
          {t("session.archived", undefined, "archived")}
        </span>
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onOpen(item.id); }}
          className="focus-ring text-left text-xs text-[var(--text-secondary)] truncate flex-1 min-w-0 rounded"
          title={displayName}
        >{displayName}</button>
        <span className="text-[10px] text-[var(--text-faint)] flex-shrink-0">{formatEnded(item.endedAt)}</span>
        <button
          onClick={(e) => { e.stopPropagation(); onRestore(item.id); }}
          className="session-nav-icon-button focus-ring text-[var(--text-tertiary)] hover:text-[var(--accent-text)] p-0.5 flex-shrink-0"
          title={t("session.restoreSession", undefined, "Restore session")}
          aria-label={t("session.restoreSession", undefined, "Restore session")}
          data-testid="session-unarchive-btn"
        >
          <Icon path={mdiRestore} size={0.5} />
        </button>
        <button
          onClick={(e) => { e.stopPropagation(); setConfirmOpen(true); }}
          disabled={deleting}
          className="session-nav-icon-button focus-ring text-[var(--text-tertiary)] hover:text-[var(--severity-error-fg)] p-0.5 flex-shrink-0 disabled:cursor-default"
          title={t("session.deleteArchivedTitle", undefined, "Delete archived session?")}
          aria-label={t("session.deleteArchivedTitle", undefined, "Delete archived session?")}
          data-testid="archived-delete-btn"
        >
          <Icon path={mdiDeleteOutline} size={0.5} />
        </button>
        {(canJoin || researchMembership.membership) && (
          <div className="flex w-full flex-wrap items-center gap-2">
            <ResWorkflowMemberBadge membership={researchMembership.membership} />
            {canJoin && !researchMembership.membership && <ResWorkflowJoinButton joining={researchMembership.joining} onJoin={() => { void researchMembership.join(); }} />}
            <ResWorkflowMembershipError error={researchMembership.error} />
          </div>
        )}
      </div>}
      {confirmOpen && (
        <Confirm
          open
          onClose={() => setConfirmOpen(false)}
          title={t("session.deleteArchivedTitle", undefined, "Delete archived session?")}
          message={t(
            "session.deleteArchivedMessage",
            undefined,
            "Deletes this session's transcript and metadata permanently. This cannot be undone.",
          )}
          intent="danger"
          confirmLabel={t("common.delete", undefined, "Delete")}
          onConfirm={() => {
            setDeleting(true);
            deleteArchivedSession(item.id)
              .then(() => {
                setConfirmOpen(false);
                onDeleted?.(item.id);
              })
              .catch(() => setDeleting(false));
          }}
          testId="archived-delete-confirm"
        />
      )}
    </>
  );
}
