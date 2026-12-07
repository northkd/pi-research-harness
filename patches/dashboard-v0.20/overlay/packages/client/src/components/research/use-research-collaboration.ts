import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePluginSocket, useShellConnectionStatus } from "@blackbelt-technology/dashboard-plugin-runtime";
import type { ServerToBrowserMessage } from "@blackbelt-technology/pi-dashboard-shared/browser-protocol.js";
import type {
  ResearchBlackboardSnapshot,
  ResearchCommunicationMetadata,
  ResearchRouterDecisionLink,
  ResearchRouterState,
  RouterDecisionRecord,
} from "@blackbelt-technology/pi-dashboard-shared/res-workflow.js";
import type { ResearchModelTier } from "@blackbelt-technology/pi-dashboard-shared/research-session.js";
import { useApiBase } from "../../lib/api/api-context.js";

export interface CollaborationLimits { maxMultiAgents: number; maxSubagents: number }
export interface CollaborationMember {
  title?: string | null; role?: string; task?: string; taskId?: string; model?: string; status?: string; parentSessionId?: string;
  requestedModel?: string; modelTier?: ResearchModelTier;
}
export type CollaborationRouterDecision = ResearchRouterDecisionLink
  & Partial<Pick<RouterDecisionRecord, "suggestedUnits" | "attempts" | "routerModelRequested" | "sessionId">>;
export interface CollaborationTenure {
  id: string; ordinal: number; mainSessionId: string; status: "current" | "historical" | "removed";
  startedAt: string; endedAt?: string;
  sessionIds: string[]; snapshots: Record<string, CollaborationMember>; detachedSessionIds?: string[];
}
export interface CollaborationPlanTask {
  id: string;
  role: string;
  task: string;
  status: string;
  stage?: string;
  requestedModel?: string;
  modelTier?: ResearchModelTier;
  sessionId?: string;
  requestId?: string;
  waitingReason?: string;
  queueReason?: string;
  queueRank?: number;
  rank?: number;
  dependsOn?: string[];
  error?: string;
  summary?: string;
  resultSummary?: string;
  evidence?: string[];
  taskTruncated?: boolean;
  createdAt?: string;
  startedAt?: string;
  launchedAt?: string;
  finishedAt?: string;
}
export interface CollaborationPlan {
  id: string;
  clientPlanId?: string;
  mode?: string;
  tenureId?: string;
  parentSessionId: string;
  rootSessionId?: string;
  revision?: number;
  status?: string;
  error?: string;
  concurrency?: number;
  effectiveConcurrency?: number;
  suspendedReason?: string;
  schedulingPaused?: boolean;
  readOnly?: boolean;
  createdAt?: string;
  updatedAt?: string;
  routerDecision?: ResearchRouterDecisionLink;
  tasks: CollaborationPlanTask[];
}
export interface CollaborationNativeQueueItem {
  id?: string;
  requestId?: string;
  nativeRunId?: string;
  parentSessionId?: string;
  tenureId?: string;
  role?: string;
  model?: string;
  task?: string;
  status: string;
  rank?: number;
  queueReason?: string;
  createdAt?: string;
  startedAt?: string;
  updatedAt?: string;
  releasedAt?: string;
}
export interface CollaborationCommunicationItem extends Partial<Omit<ResearchCommunicationMetadata, "edgeKind">> {
  id: string;
  from: string;
  to: string;
  kind: "request" | "reply" | "decision" | "progress" | "result" | string;
  status?: "completed" | "partial" | "blocked" | "failed" | string | null;
  edgeKind?: ResearchCommunicationMetadata["edgeKind"] | string;
  broadcast?: boolean;
  summary: string;
  evidence?: string[];
  resolved?: boolean;
  peerSettled?: boolean;
  replyTo?: string | null;
  createdAt: string;
}
export type SupervisionStatus =
  | "provisioning"
  | "monitoring"
  | "standby"
  | "hibernated"
  | "waiting_external"
  | "escalated"
  | "stalled"
  | "retired"
  | "disabled";

export type SupervisionDiagnosisCategory =
  | "ON_TRACK"
  | "GOAL_COMPLETED"
  | "SELF_STOPPED"
  | "RESOURCE_EXTERNAL_WAIT"
  | "RESOURCE_HARD_BLOCK"
  | "CHARTER_DRIFT_BY_USER"
  | "METHOD_DEADLOCK"
  | "CAPABILITY_REPLAN"
  | "MAIN_ASSERTED_COMPLETE"
  | "LIP_SERVICE_STALL";

export interface SupervisionDiagnosis {
  category: SupervisionDiagnosisCategory | null;
  summary: string;
  evidence: string[];
  updatedAt: string;
  nextAction?: string | null;
  targetSessionIds?: string[];
}

export interface SupervisionSnapshot {
  enabled: boolean;
  tenureId: string | null;
  mainSessionId: string | null;
  supervisorSessionId: string | null;
  status: SupervisionStatus;
  activeGoalHermes: boolean;
  lastEventAt: string | null;
  lastCheckAt: string | null;
  lastHibernatedAt: string | null;
  nextExternalCheckAt: string | null;
  externalWaitReason: string | null;
  stallRounds: number;
  fused: boolean;
  fusedReason: string | null;
  diagnosis: SupervisionDiagnosis | null;
  historyCount: number;
}

export interface CollaborationSnapshot {
  schema: "pi-research-collaboration.v1"; cwd: string; adopted: boolean; revision: number;
  currentTenureId: string | null; currentMainSessionId: string | null;
  limits: CollaborationLimits; limitMaximums: CollaborationLimits;
  tenures: CollaborationTenure[]; plans: CollaborationPlan[];
  nativeQueue: CollaborationNativeQueueItem[];
  communications?: CollaborationCommunicationItem[];
  routerState?: ResearchRouterState | null;
  blackboard?: ResearchBlackboardSnapshot | null;
  supervision?: SupervisionSnapshot | null;
}
type Change = { action: "select-main"; sessionId: string }
  | { action: "detach"; sessionId: string; tenureId: string }
  | ({ action: "limits" } & CollaborationLimits)
  | { action: "start"; sessionId: string; planId: string; taskId: string; queueRevision: number }
  | { action: "reorder"; sessionId: string; planId: string; taskIds: string[]; queueRevision: number }
  | { action: "native-reorder"; sessionId: string; taskIds: string[] };
const collaborationChanged = "res-workflow-collaboration-changed";

function errorMessageForCode(code: string): string {
  switch (code) {
    case "research-collaboration-revision-conflict":
    case "research-queue-revision-conflict":
    case "research-native-queue-changed":
      return "队列状态刚刚发生变化，已为您刷新最新队列，请重试。";
    case "research-queue-dependencies-pending":
      return "前置依赖任务尚未完成，暂不可提前启动。";
    case "research-dispatch-scheduling-paused":
      return "当前计划调度已暂停，暂不可启动排队任务。";
    case "research-queue-task-not-queued":
      return "该任务已不在排队状态。";
    default:
      return code;
  }
}

function snapshotOf(value: unknown): CollaborationSnapshot {
  const row = value as CollaborationSnapshot | null;
  if (!row || row.schema !== "pi-research-collaboration.v1" || typeof row.cwd !== "string"
      || typeof row.adopted !== "boolean" || !Number.isSafeInteger(row.revision)
      || !row.limits || !row.limitMaximums || !Array.isArray(row.tenures) || !Array.isArray(row.plans) || !Array.isArray(row.nativeQueue)) {
    throw new Error("协作响应无效");
  }
  return {
    ...row,
    communications: row.communications ?? [],
    routerState: row.routerState ?? null,
    blackboard: row.blackboard ?? null,
    supervision: row.supervision ?? null,
  };
}

class CollaborationRequestError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(errorMessageForCode(code));
    this.status = status;
    this.code = code;
  }
}

async function request(url: string, options: RequestInit) {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new CollaborationRequestError(response.status, typeof body?.code === "string" ? body.code : `HTTP ${response.status}`);
  }
  return snapshotOf(body);
}

export function useResearchCollaboration(cwd: string, visible: boolean, connectionGeneration?: number, { poll = true } = {}) {
  const apiBase = useApiBase();
  const socket = usePluginSocket();
  const authorized = useShellConnectionStatus() !== "auth_required";
  const scope = JSON.stringify([apiBase, cwd, connectionGeneration, authorized]);
  const endpoint = `${apiBase}/api/res-workflow/collaboration`;
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const [record, setRecord] = useState<{ scope: string; snapshot: CollaborationSnapshot | null; error: string | null }>();
  const [pendingScope, setPendingScope] = useState<string | null>(null);
  const [queueFeedback, setQueueFeedback] = useState<string | null>(null);
  const mutation = useRef<symbol | null>(null);
  const reading = useRef<AbortController | null>(null);
  const refreshQueued = useRef(false);
  const visibleRecord = record?.scope === scope ? record : undefined;
  const snapshot = visibleRecord?.snapshot ?? null;
  const watchScope = useMemo(() => {
    const ids = new Set(snapshot?.tenures.flatMap(tenure => tenure.sessionIds));
    if (snapshot?.currentMainSessionId) ids.add(snapshot.currentMainSessionId);
    if (snapshot?.supervision?.supervisorSessionId) ids.add(snapshot.supervision.supervisorSessionId);
    for (const plan of snapshot?.plans ?? []) {
      ids.add(plan.parentSessionId);
      for (const task of plan.tasks ?? []) if (task.sessionId) ids.add(task.sessionId);
    }
    return { cwd: snapshot?.cwd ?? cwd, adopted: snapshot?.adopted, ids };
  }, [snapshot, cwd]);
  const watch = useRef(watchScope);
  watch.current = watchScope;

  useEffect(() => {
    setQueueFeedback(null);
  }, [scope]);

  const clearQueueFeedback = useCallback(() => setQueueFeedback(null), []);

  const refresh = useCallback(async function refresh() {
    if (!visible || !authorized || document.hidden || mutation.current || currentScope.current !== scope) return;
    if (reading.current) {
      refreshQueued.current = true;
      return;
    }
    refreshQueued.current = false;
    const controller = new AbortController();
    reading.current = controller;
    try {
      const next = await request(`${endpoint}?${new URLSearchParams({ cwd })}`, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]),
      });
      if (currentScope.current === scope && !controller.signal.aborted) setRecord({ scope, snapshot: next, error: null });
    } catch (error) {
      if (currentScope.current === scope && !controller.signal.aborted) {
        const refused = error instanceof CollaborationRequestError && [401, 403, 404].includes(error.status);
        setRecord(previous => ({ scope, snapshot: !refused && previous?.scope === scope ? previous.snapshot : null,
          error: error instanceof Error ? error.message : "读取协作状态失败" }));
      }
    } finally {
      if (reading.current === controller) {
        reading.current = null;
        if (refreshQueued.current) void refresh();
      }
    }
  }, [authorized, cwd, endpoint, scope, visible]);

  useEffect(() => {
    if (!visible || !authorized) return;
    void refresh();
    const timer = poll ? window.setInterval(() => void refresh(), 3000) : undefined;
    const onVisible = () => void refresh();
    const onChanged = (event: Event) => {
      const update = (event as CustomEvent<{ cwd: string; endpoint: string }>).detail;
      if (update?.cwd === watch.current.cwd && update.endpoint === endpoint) void refresh();
    };
    let registryTimer: number | undefined;
    const onRegistry = (event: MessageEvent) => {
      if (registryTimer !== undefined || typeof event.data !== "string") return;
      const type = /^\s*\{\s*"type"\s*:\s*"([^"]+)"/.exec(event.data)?.[1];
      if (type === "event") {
        if (!/"eventType"\s*:\s*"(agent_end|tool_execution_end)"/.test(event.data)) return;
      } else if (type !== "session_added" && type !== "session_updated" && type !== "session_removed" && type !== "session_archived") {
        return;
      }
      let message: ServerToBrowserMessage;
      try { message = JSON.parse(event.data); } catch { return; }
      const project = watch.current;
      let relevant = false;
      if (message.type === "session_added") {
        relevant = message.session.resWorkflow?.canonicalCwd === project.cwd
          || message.session.researchSession?.workflowCwd === project.cwd
          || (project.adopted === true && message.session.cwd === project.cwd);
      } else if (message.type === "session_updated") {
        relevant = message.updates.resWorkflow?.canonicalCwd === project.cwd || message.updates.researchSession?.workflowCwd === project.cwd
          || (project.ids.has(message.sessionId) && (message.updates.status !== undefined || message.updates.name !== undefined));
      } else if (message.type === "session_removed" || message.type === "session_archived") {
        relevant = project.ids.has(message.sessionId);
      } else if (message.type === "event" && project.ids.has(message.sessionId)) {
        relevant = message.event.eventType === "agent_end"
          || (message.event.eventType === "tool_execution_end" && message.event.data?.toolName === "research_dispatch");
      }
      if (relevant) registryTimer = window.setTimeout(() => { registryTimer = undefined; void refresh(); }, 150);
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener(collaborationChanged, onChanged);
    socket?.addEventListener("message", onRegistry);
    return () => {
      reading.current?.abort();
      reading.current = null;
      refreshQueued.current = false;
      window.clearInterval(timer);
      window.clearTimeout(registryTimer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener(collaborationChanged, onChanged);
      socket?.removeEventListener("message", onRegistry);
    };
  }, [authorized, endpoint, poll, refresh, socket, visible]);

  async function change(input: Change) {
    if (!snapshot || !authorized || mutation.current || currentScope.current !== scope) return false;
    const token = Symbol();
    mutation.current = token;
    reading.current?.abort();
    reading.current = null;
    setPendingScope(scope);
    try {
      const next = await request(endpoint, {
        method: "POST", signal: AbortSignal.timeout(20_000), headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...input, cwd: snapshot.cwd, expectedRevision: snapshot.revision }),
      });
      if (currentScope.current !== scope) return false;
      setRecord({ scope, snapshot: next, error: null });
      const queueAction = (next as CollaborationSnapshot & {
        queueAction?: { startResult?: { status?: string; waitingReason?: string } };
      }).queueAction;
      if (input.action === "start") {
        const resultStatus = queueAction?.startResult?.status;
        if (resultStatus === "running" || resultStatus === "launching") {
          setQueueFeedback("已插队并立即启动");
        } else {
          const reason = queueAction?.startResult?.waitingReason === "capacity"
            ? "当前并发已满，空出槽位后将最先启动"
            : "已移至队首，等待调度启动";
          setQueueFeedback(`已插队至队首（${reason}）`);
        }
      } else if (input.action === "reorder" || input.action === "native-reorder") {
        setQueueFeedback("调度顺序已更新");
      }
      window.dispatchEvent(new CustomEvent(collaborationChanged, { detail: { cwd: next.cwd, endpoint } }));
      return true;
    } catch (error) {
      if (currentScope.current === scope) {
        setRecord({ scope, snapshot, error: error instanceof Error ? error.message : "保存协作设置失败" });
        if (
          error instanceof CollaborationRequestError
          && ["research-collaboration-revision-conflict", "research-queue-revision-conflict", "research-native-queue-changed"].includes(error.code)
        ) {
          window.setTimeout(() => { void refresh(); }, 0);
        }
      }
      return false;
    } finally {
      if (mutation.current === token) { mutation.current = null; setPendingScope(null); }
    }
  }

  return {
    scope,
    snapshot,
    error: visibleRecord?.error ?? null,
    pending: pendingScope === scope,
    queueFeedback,
    clearQueueFeedback,
    change,
    refresh,
  };
}
