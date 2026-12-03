import type { ContextUsageInfo } from "../components/session/SessionList.js";

/** Minimal shape of an event-reduced session state needed for context usage. */
interface StateLike {
  contextUsage?: { tokens: number | null; contextWindow: number };
  compaction?: import("../components/session/SessionList.js").ContextUsageInfo["compaction"];
}

/** Minimal shape of a server-persisted session needed for context usage. */
interface SessionLike {
  contextTokens?: number | null;
  contextWindow?: number;
}

export function reconcileContextUsage(usage: ContextUsageInfo, ...knownWindows: (number | undefined)[]): ContextUsageInfo {
  let contextWindow = usage.contextWindow;
  for (const window of knownWindows) {
    if (window !== undefined && Number.isFinite(window) && window > 0 && (!Number.isFinite(contextWindow) || window > contextWindow)) {
      contextWindow = window;
    }
  }
  return Object.is(contextWindow, usage.contextWindow) ? usage : { ...usage, contextWindow };
}

/**
 * Build the per-session context-usage map consumed by both the session card
 * and the composer. Live tokens use the largest reported context window.
 * Before a live turn arrives, use the persisted count and window.
 * See change: align-content-header-context-usage.
 */
export function buildContextUsageMap(
  sessionStates: Map<string, StateLike>,
  sessions: Map<string, SessionLike>,
): Map<string, ContextUsageInfo> {
  const map = new Map<string, ContextUsageInfo>();
  // First: populate from event-reduced state (live sessions). Merge in the
  // compaction metadata (sibling field on the reducer state) so the
  // ContextUsageBar can render its badge. See change: adopt-pi-074-080-features.
  for (const [id, state] of sessionStates) {
    if (state.contextUsage) {
      map.set(id, reconcileContextUsage({
        ...state.contextUsage,
        ...(state.compaction ? { compaction: state.compaction } : {}),
      }, sessions.get(id)?.contextWindow));
    }
  }
  // Second: fill in from server-persisted session data (covers all sessions).
  for (const [id, session] of sessions) {
    if (!map.has(id) && session.contextWindow && session.contextTokens !== undefined) {
      map.set(id, { tokens: session.contextTokens ?? null, contextWindow: session.contextWindow });
    }
  }
  return map;
}
