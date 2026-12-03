const sessions = new Map();

export function getRouterSessionState(sessionId, create = false) {
  if (typeof sessionId !== 'string' || !sessionId) return undefined;
  if (create && !sessions.has(sessionId)) {
    if (sessions.size >= 128) sessions.delete(sessions.keys().next().value);
    sessions.set(sessionId, {});
  }
  return sessions.get(sessionId);
}

export function getLatestRouterDecision(sessionId) {
  return getRouterSessionState(sessionId)?.latestDecision;
}

export function getActiveRouterDecision(sessionId) {
  return getRouterSessionState(sessionId)?.turn?.decision;
}

export function setLatestRouterDecision(sessionId, decision) {
  if (!decision) {
    sessions.delete(sessionId);
    return;
  }
  const session = getRouterSessionState(sessionId, true);
  if (!session) return;
  session.latestDecision = decision;
  session.turn ??= {};
  session.turn.decision = decision;
}
