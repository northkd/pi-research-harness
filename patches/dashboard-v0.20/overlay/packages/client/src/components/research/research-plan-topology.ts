import type { ResearchWorkbenchRelation } from "@blackbelt-technology/pi-dashboard-shared/research-workbench.js";
import type { ResearchRouterChannel, ResearchRouterState, RouterDecisionRecord } from "@blackbelt-technology/pi-dashboard-shared/res-workflow.js";
import type { ResearchModelTier } from "@blackbelt-technology/pi-dashboard-shared/research-session.js";
import { RESEARCH_STAGE_IDS, type ConfiguredRole, type ResearchExecution, type ResearchExecutionOriginKind } from "./research-projection.js";
import type { CollaborationCommunicationItem, CollaborationPlan, CollaborationPlanTask, CollaborationRouterDecision, CollaborationSnapshot, CollaborationTenure } from "./use-research-collaboration.js";
import { layoutStagedTopology, resolveSessionParents, type CanvasBounds, type CanvasNode, type CanvasSize } from "./research-agent-canvas-layout.js";
import { cleanTaskHeadline, readableLabel, researchRoleLabel, stripCommonTaskPrefix } from "./research-agent-labels.js";

export type WorkTriState = "in_progress" | "queued" | "ended";

export function tenurePlans(snapshot: CollaborationSnapshot, tenure: CollaborationTenure): CollaborationPlan[] {
  const members = new Set(tenure.sessionIds.filter(id => !tenure.detachedSessionIds?.includes(id)));
  return snapshot.plans.filter(plan => plan.tenureId ? plan.tenureId === tenure.id : members.has(plan.parentSessionId));
}

export interface PlanTaskProgressSummary {
  id: string;
  role: string;
  task: string;
  state: WorkTriState;
  rawStatus: string;
  sessionId?: string;
  stage?: string;
  waitingReason?: string;
  queueRank?: number;
  dependsOn?: string[];
  error?: string;
  summary?: string;
  requestedModel?: string;
  modelTier?: ResearchModelTier;
}

export interface PlanSummary {
  id: string;
  createdAt?: string;
  label: string;
  parentSessionId: string;
  state: WorkTriState;
  rawStatus?: string;
  total: number;
  ended: number;
  completed: number;
  cancelled: number;
  effectiveTotal: number;
  isCancelled: boolean;
  blocked: number;
  failed: number;
  inProgress: number;
  queued: number;
  progressPercent: number;
  tasks: PlanTaskProgressSummary[];
}

export interface PlansAggregateSummary {
  phase: "awaiting-plan" | "working" | "completed";
  totalPlans: number;
  endedPlans: number;
  inProgressPlans: number;
  queuedPlans: number;
  totalTasks: number;
  endedTasks: number;
  completedTasks: number;
  cancelledTasks: number;
  effectiveTotalTasks: number;
  blockedTasks: number;
  failedTasks: number;
  inProgressTasks: number;
  queuedTasks: number;
  progressPercent: number;
  plans: PlanSummary[];
}

export interface TopologyRoleGroup {
  roleName: string;
  roleObj: ConfiguredRole;
  executions: ResearchExecution[];
  latest: ResearchExecution;
}

export interface TopologySessionCluster {
  sessionExec: ResearchExecution;
  title: string;
  sessionTitle?: string | null;
  roleObj: ConfiguredRole;
  isCaptain: boolean;
  childSubs: ResearchExecution[];
  childRoleGroups: TopologyRoleGroup[];
  isUserCreated?: boolean;
  origin?: ResearchExecutionOriginKind;
  originLabel?: string;
  creatorSessionId?: string;
  creatorLabel?: string;
  assignedRole?: string;
  workflowDuty?: string;
  planId?: string;
  planTaskId?: string;
  dependsOn?: string[];
}

type TopologyItemData =
  | {
      kind: "router";
      id: "router-hub";
      parentId: string;
    }
  | {
      kind: "session";
      id: string;
      parentId: string | null;
      cluster: TopologySessionCluster;
      planTask?: PlanTaskProgressSummary;
    }
  | {
      kind: "plan";
      id: string;
      parentId: string;
      plan: PlanSummary;
      rawPlan: CollaborationPlan;
      multiAgentCount: number;
    }
  | {
      kind: "plan-awaiting";
      id: string;
      parentId: string;
    }
  | {
      kind: "plan-task";
      id: string;
      parentId: string;
      planId: string;
      task: PlanTaskProgressSummary;
      rawTask: CollaborationPlanTask;
    }
  | {
      kind: "subagent-role";
      id: string;
      parentId: string;
      sessionId: string;
      group: TopologyRoleGroup;
      expandKey: string;
    }
  | {
      kind: "subagent-empty";
      id: string;
      parentId: string;
      cluster: TopologySessionCluster;
    }
  | {
      kind: "subagent-run";
      id: string;
      parentId: string;
      sessionId: string;
      group: TopologyRoleGroup;
      execution: ResearchExecution;
      roundIndex: number;
    };

export type TopologyStatus = "active" | "queued" | "done" | "failed" | "cancelled" | "idle" | "stale";

export interface TopologyStepAgent {
  id: string;
  label: string;
  role: string;
  rawRole: string;
  status: TopologyStatus;
  modelTier?: ResearchModelTier;
}

export interface TopologyStep {
  index: number;
  label: string;
  activeCount: number;
  queuedCount: number;
  doneCount: number;
  failedCount: number;
  agents: TopologyStepAgent[];
}

export type TopologyItem = TopologyItemData & {
  stepIndex: number | null;
  stepLabel: string;
  stageLabel: string;
  agent: TopologyStepAgent;
  compactTitle?: string;
  hidden: boolean;
};

export interface TopologyDispatchTarget {
  id: string;
  key: string;
  status: TopologyStatus;
  decisionId?: string;
}

export interface TopologyRouterInfo {
  activeModel: string | null;
  providerChannel: ResearchRouterChannel | null;
  fallbackChain: readonly ["OC", "Sqface", "官方"];
  fallbackUsed: boolean;
  attempts: RouterDecisionRecord["attempts"];
  latestDecision: CollaborationRouterDecision | null;
  recentDecisions: CollaborationRouterDecision[];
  dispatchedTargetIds: string[];
  targets: TopologyDispatchTarget[];
}

export interface TopologyCommunicationEdge {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  count: number;
  crossPlan: boolean;
  latestIntent: CollaborationCommunicationItem["intent"];
  latestSummary: string;
  messageIds: string[];
}

export interface PositionedTopologyNode extends CanvasNode {
  parentId: string | null;
  depth: number;
  item: TopologyItem;
}

export interface TopologyDependencyEdge {
  id: string;
  fromId: string;
  toId: string;
}

export interface TopologyScene {
  width: number;
  height: number;
  nodes: PositionedTopologyNode[];
  edges: TopologyDependencyEdge[];
  stepBounds: Map<number, CanvasBounds>;
}

const ENDED_STATUSES = new Set([
  "ended", "completed", "complete", "failed", "error", "cancelled", "canceled", "stopped", "skipped", "released", "blocked",
]);
const QUEUED_STATUSES = new Set(["queued", "pending", "waiting"]);
const BLOCKED_STATUSES = new Set(["blocked"]);
const FAILED_STATUSES = new Set(["failed", "error", "stopped"]);
const ACTIVE_STATUSES = new Set(["running", "streaming", "started", "launching", "stopping"]);
const STAGE_LABELS: Record<string, string> = {
  "1-idea": "调研与发散",
  "2-experiment": "实验与验证",
  "3-review": "对抗评审",
  "4-summary": "结论核对",
  "5-writing": "论文与审计",
};

export const topologyStatusLabel: Record<TopologyStatus, string> = {
  active: "正在工作", queued: "排队中", done: "已完成", failed: "未完成",
  cancelled: "已取消", idle: "待命", stale: "观测已过期",
};

export type PlanTaskStatusTone = "completed" | "cancelled" | "blocked" | "failed" | "queued" | "in_progress";

export interface PlanTaskStatusMeta {
  tone: PlanTaskStatusTone;
  label: string;
  shortLabel: string;
  incomplete: boolean;
}

export function planTaskStatusMeta(rawStatus?: string, error?: string): PlanTaskStatusMeta {
  const normalized = (rawStatus ?? "").toLowerCase();
  if (normalized === "cancelled" || normalized === "canceled" || (normalized === "blocked" && error === "research-dispatch-cancelled")) {
    return { tone: "cancelled", label: "已取消", shortLabel: "已取消", incomplete: false };
  }
  if (normalized === "completed" || normalized === "complete") {
    return { tone: "completed", label: "已完成", shortLabel: "完成", incomplete: false };
  }
  if (BLOCKED_STATUSES.has(normalized)) {
    return { tone: "blocked", label: "受阻 · 未完成", shortLabel: "受阻", incomplete: true };
  }
  if (FAILED_STATUSES.has(normalized)) {
    return { tone: "failed", label: "失败 · 未完成", shortLabel: "失败", incomplete: true };
  }
  if (QUEUED_STATUSES.has(normalized)) {
    return { tone: "queued", label: "排队中", shortLabel: "排队", incomplete: true };
  }
  if (normalized === "recovery-required") {
    return { tone: "in_progress", label: "待恢复", shortLabel: "待恢复", incomplete: true };
  }
  if (ENDED_STATUSES.has(normalized)) {
    return { tone: "completed", label: "已结束", shortLabel: "结束", incomplete: false };
  }
  return { tone: "in_progress", label: "执行中", shortLabel: "进行中", incomplete: true };
}

export function normalizeWorkState(status?: string): WorkTriState {
  const normalized = (status ?? "").toLowerCase();
  if (ENDED_STATUSES.has(normalized)) return "ended";
  if (QUEUED_STATUSES.has(normalized)) return "queued";
  return "in_progress";
}

export function triStateLabel(state: WorkTriState): string {
  if (state === "ended") return "已结束";
  if (state === "queued") return "排队中";
  return "进行中";
}

export function shortPlanLabel(plan: Pick<CollaborationPlan, "id" | "clientPlanId">, maxLength = 22): string {
  const label = readableLabel(plan.clientPlanId) || readableLabel(plan.id) || "执行计划";
  return clipText(label, maxLength);
}

function clipText(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

/**
 * Derive a human-readable Plan title from its task headlines / linked session titles
 * instead of exposing internal kebab-case `clientPlanId` slugs.
 */
export function humanPlanTitle(
  plan: Pick<CollaborationPlan, "id" | "clientPlanId" | "tasks">,
  sessionTitles?: Readonly<Record<string, string>>,
  maxLength?: number,
): string {
  const tasks = plan.tasks ?? [];
  if (tasks.length === 0) return shortPlanLabel(plan, maxLength);
  const headlines = tasks.map(task => cleanTaskHeadline(task, sessionTitles)).filter(Boolean);
  if (headlines.length === 0) return shortPlanLabel(plan, maxLength);
  if (headlines.length === 1) return clipText(headlines[0]!, maxLength ?? 26);

  const split = headlines.map(head => {
    const sepIndex = head.search(/[｜|]/);
    return sepIndex > 0
      ? [head.slice(0, sepIndex).trim(), head.slice(sepIndex + 1).trim()] as const
      : null;
  });
  if (split.every((pair): pair is readonly [string, string] => Boolean(pair && pair[0] && pair[1]))) {
    const lefts = split.map(pair => pair[0]);
    const rights = split.map(pair => pair[1]);
    if (new Set(rights).size === 1) {
      return clipText(`${rights[0]}（${lefts[0]} 等）`, maxLength ?? 28);
    }
    if (new Set(lefts).size === 1) {
      return clipText(`${lefts[0]}｜${rights[0]} 等`, maxLength ?? 28);
    }
    const joined = lefts.slice(0, 3).join("/");
    if (joined.length <= 20) {
      return clipText(`${joined} 等分析`, maxLength ?? 26);
    }
  }
  return clipText(`${headlines[0]} 等`, maxLength ?? 26);
}

export function summarizePlan(
  plan: CollaborationPlan,
  defaultParentSessionId = "",
  sessionTitles?: Readonly<Record<string, string>>,
  maxTitleLength?: number,
): PlanSummary {
  const tasks: PlanTaskProgressSummary[] = (plan.tasks ?? []).map(task => ({
    id: task.id,
    role: task.role,
    task: task.task,
    state: normalizeWorkState(task.status),
    rawStatus: task.status,
    sessionId: task.sessionId,
    stage: task.stage,
    waitingReason: task.waitingReason,
    queueRank: task.queueRank ?? task.rank,
    dependsOn: task.dependsOn,
    error: task.error,
    summary: task.summary,
    requestedModel: task.requestedModel,
    modelTier: task.modelTier,
  }));
  const taskTones = tasks.map(task => planTaskStatusMeta(task.rawStatus, task.error).tone);
  const cancelled = taskTones.filter(tone => tone === "cancelled").length;
  const blocked = taskTones.filter(tone => tone === "blocked").length;
  const failed = taskTones.filter(tone => tone === "failed").length;
  const completed = taskTones.filter(tone => tone === "completed").length;
  const ended = completed + cancelled + blocked + failed;
  const inProgress = tasks.filter(task => task.state === "in_progress").length;
  const queued = tasks.filter(task => task.state === "queued").length;
  const total = tasks.length;
  const effectiveTotal = total - cancelled;
  const rawStatus = (plan.status ?? "").toLowerCase();
  const isCancelled = rawStatus === "cancelled" || rawStatus === "canceled"
    || (rawStatus === "blocked" && plan.error === "research-dispatch-cancelled" && blocked === 0 && failed === 0);

  let state: WorkTriState = "in_progress";
  if (total === 0) {
    state = normalizeWorkState(plan.status);
  } else if (ended === total || ENDED_STATUSES.has((plan.status ?? "").toLowerCase())) {
    state = "ended";
  } else if (inProgress === 0 && ended === 0 && queued > 0) {
    state = "queued";
  }

  return {
    id: plan.id,
    createdAt: plan.createdAt,
    label: humanPlanTitle(plan, sessionTitles, maxTitleLength),
    parentSessionId: plan.parentSessionId || defaultParentSessionId,
    state,
    rawStatus: plan.status,
    total,
    ended,
    completed,
    cancelled,
    effectiveTotal,
    isCancelled,
    blocked,
    failed,
    inProgress,
    queued,
    progressPercent: effectiveTotal > 0
      ? Math.round((completed / effectiveTotal) * 100)
      : cancelled > 0 || isCancelled ? 0 : state === "ended" ? 100 : 0,
    tasks,
  };
}

export function summarizePlansForScope(
  plans: ReadonlyArray<CollaborationPlan> | undefined,
  options: {
    tenureId?: string | null;
    mainSessionId?: string | null;
    sessionIds?: ReadonlyArray<string>;
    sessionTitles?: Readonly<Record<string, string>>;
  } = {},
): PlansAggregateSummary {
  const allowedSessions = new Set(options.sessionIds ?? []);
  if (options.mainSessionId) allowedSessions.add(options.mainSessionId);
  const relevant = (plans ?? []).filter(plan => {
    if (options.tenureId && plan.tenureId) return plan.tenureId === options.tenureId;
    if (allowedSessions.size > 0 && plan.parentSessionId) return allowedSessions.has(plan.parentSessionId);
    return !options.tenureId;
  });

  const summaries = relevant.map(plan => summarizePlan(plan, options.mainSessionId ?? "", options.sessionTitles));
  const totalPlans = summaries.length;
  const endedPlans = summaries.filter(plan => plan.state === "ended").length;
  const inProgressPlans = summaries.filter(plan => plan.state === "in_progress").length;
  const queuedPlans = summaries.filter(plan => plan.state === "queued").length;
  const totalTasks = summaries.reduce((sum, plan) => sum + plan.total, 0);
  const endedTasks = summaries.reduce((sum, plan) => sum + plan.ended, 0);
  const completedTasks = summaries.reduce((sum, plan) => sum + plan.completed, 0);
  const cancelledTasks = summaries.reduce((sum, plan) => sum + plan.cancelled, 0);
  const effectiveTotalTasks = totalTasks - cancelledTasks;
  const blockedTasks = summaries.reduce((sum, plan) => sum + plan.blocked, 0);
  const failedTasks = summaries.reduce((sum, plan) => sum + plan.failed, 0);
  const inProgressTasks = summaries.reduce((sum, plan) => sum + plan.inProgress, 0);
  const queuedTasks = summaries.reduce((sum, plan) => sum + plan.queued, 0);
  const phase = totalPlans === 0 ? "awaiting-plan" : endedPlans === totalPlans ? "completed" : "working";

  return {
    phase,
    totalPlans,
    endedPlans,
    inProgressPlans,
    queuedPlans,
    totalTasks,
    endedTasks,
    completedTasks,
    cancelledTasks,
    effectiveTotalTasks,
    blockedTasks,
    failedTasks,
    inProgressTasks,
    queuedTasks,
    progressPercent: effectiveTotalTasks > 0
      ? Math.round((completedTasks / effectiveTotalTasks) * 100)
      : cancelledTasks > 0 || summaries.some(plan => plan.isCancelled) ? 0 : phase === "completed" ? 100 : 0,
    plans: summaries,
  };
}

function resolveSessionNodeId(clusterById: ReadonlyMap<string, TopologySessionCluster>, sessionId?: string | null): string | null {
  if (!sessionId) return null;
  if (clusterById.has(sessionId)) return sessionId;
  if (clusterById.has(`session-${sessionId}`)) return `session-${sessionId}`;
  for (const [execId, cluster] of clusterById) {
    if (cluster.sessionExec.sessionId === sessionId) return execId;
  }
  return null;
}

function executionStatus(row: ResearchExecution, stale: boolean): TopologyStatus {
  if (stale && row.source === "observation") return "stale";
  const status = row.status.toLowerCase();
  if (ACTIVE_STATUSES.has(status)) return "active";
  if (QUEUED_STATUSES.has(status)) return "queued";
  if (FAILED_STATUSES.has(status) || BLOCKED_STATUSES.has(status)) return "failed";
  if (status === "cancelled" || status === "canceled") return "cancelled";
  return ENDED_STATUSES.has(status) ? "done" : "idle";
}

function dispatchStatus(task: PlanTaskProgressSummary): TopologyStatus {
  switch (planTaskStatusMeta(task.rawStatus, task.error).tone) {
    case "completed": return "done";
    case "cancelled": return "cancelled";
    case "blocked":
    case "failed": return "failed";
    case "queued": return "queued";
    case "in_progress": return task.rawStatus === "recovery-required" ? "idle" : "active";
  }
}

function itemStage(item: TopologyItemData): string | undefined {
  switch (item.kind) {
    case "session": return item.planTask?.stage ?? item.cluster.sessionExec.stage;
    case "plan-task": return item.task.stage;
    case "subagent-role": return item.group.latest.stage;
    case "subagent-run": return item.execution.stage;
  }
}

function itemAgent(item: TopologyItemData, captainId: string | null, stale: boolean, routerStatus: TopologyStatus): Omit<TopologyStepAgent, "rawRole"> {
  const { id } = item;
  switch (item.kind) {
    case "router": return { id, label: "旁观路由", role: "旁观路由", status: routerStatus };
    case "session": {
      const row = item.cluster.sessionExec;
      const status = executionStatus(row, stale);
      return { id, label: item.cluster.title,
        role: id === captainId ? "主控" : readableLabel(item.planTask?.role ?? item.cluster.assignedRole ?? row.role ?? item.cluster.roleObj.name) || "协作智能体",
        status: item.planTask ? dispatchStatus(item.planTask) : status,
        modelTier: item.planTask?.modelTier ?? row.modelTier };
    }
    case "plan": return { id, label: item.plan.label, role: "执行计划", status: item.plan.blocked + item.plan.failed > 0 && item.plan.state === "ended"
      ? "failed" : item.plan.isCancelled ? "cancelled" : item.plan.state === "ended" ? "done" : item.plan.state === "queued" ? "queued" : "active" };
    case "plan-awaiting": return { id, label: "等待执行计划", role: "执行计划", status: "idle" };
    case "plan-task": return { id, label: cleanTaskHeadline(item.task) || item.task.role, role: item.task.role,
      status: dispatchStatus(item.task), modelTier: item.task.modelTier };
    case "subagent-role": return { id, label: item.group.roleName, role: item.group.roleName,
      status: item.group.executions.some(row => executionStatus(row, stale) === "active") ? "active" : executionStatus(item.group.latest, stale),
      modelTier: item.group.latest.modelTier };
    case "subagent-run": return { id, label: item.group.roleName, role: item.group.roleName,
      status: executionStatus(item.execution, stale), modelTier: item.execution.modelTier };
    case "subagent-empty": return { id, label: "暂无子代理", role: "子代理", status: "idle" };
  }
}

function routerDecisions(
  plans: ReadonlyArray<CollaborationPlan>,
  routerState?: ResearchRouterState | null,
): CollaborationRouterDecision[] {
  const decisions = new Map<string, CollaborationRouterDecision>();
  for (const plan of plans) {
    if (plan.routerDecision?.decisionId) decisions.set(plan.routerDecision.decisionId, plan.routerDecision);
  }
  for (const decision of [...(routerState?.recentDecisions ?? []), routerState?.latestDecision]) {
    if (decision?.decisionId) decisions.set(decision.decisionId, decision);
  }
  return [...decisions.values()].sort((a, b) => Date.parse(b.decidedAt) - Date.parse(a.decidedAt));
}

function aggregateTopologyCommunications(
  communications: readonly CollaborationCommunicationItem[],
  resolveEndpoint: (sessionId: string, planId?: string | null, taskId?: string | null) => string | null,
): TopologyCommunicationEdge[] {
  const edges = new Map<string, TopologyCommunicationEdge>();
  const seen = new Set<string>();
  const sorted = [...communications].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  for (const message of sorted) {
    const crossPlan = message.edgeKind === "cross-plan-peer" || message.crossPlan === true;
    if (seen.has(message.id) || message.edgeKind === "parent-child" || (!crossPlan && message.edgeKind !== "peer")) continue;
    const from = resolveEndpoint(message.from, message.sourcePlanId, message.sourceTaskId);
    const to = resolveEndpoint(message.to, message.targetPlanId, message.targetTaskId);
    if (!from || !to || from === to) continue;
    seen.add(message.id);
    const [fromNodeId, toNodeId] = [from, to].sort();
    const id = JSON.stringify([fromNodeId, toNodeId]);
    const edge = edges.get(id) ?? { id, fromNodeId, toNodeId, count: 0, crossPlan, latestIntent: null, latestSummary: "", messageIds: [] };
    edge.count += 1;
    edge.crossPlan ||= crossPlan;
    edge.latestIntent = message.intent ?? null;
    edge.latestSummary = message.summary;
    edge.messageIds.push(message.id);
    edges.set(id, edge);
  }
  return [...edges.values()];
}

export function buildTopologyGraph(params: {
  clusters: ReadonlyArray<TopologySessionCluster>;
  relations: ReadonlyArray<ResearchWorkbenchRelation>;
  plans?: ReadonlyArray<CollaborationPlan>;
  routerState?: ResearchRouterState | null;
  communications?: readonly CollaborationCommunicationItem[];
  mainSessionId?: string | null;
  stale?: boolean;
  showPlanGate?: boolean;
  projectFolder?: string;
  roleLabel?: (role: string) => string;
  collapsedPlanIds: ReadonlySet<string>;
  expandedSessionIds: ReadonlySet<string>;
  expandedRoleKeys: ReadonlySet<string>;
}) {
  const {
    clusters,
    relations,
    plans = [],
    routerState,
    communications = [],
    mainSessionId,
    stale = false,
    showPlanGate = false,
    projectFolder,
    roleLabel,
    collapsedPlanIds,
    expandedSessionIds,
    expandedRoleKeys,
  } = params;

  const clusterIds = clusters.map(cluster => cluster.sessionExec.id);
  const clusterById = new Map(clusters.map(cluster => [cluster.sessionExec.id, cluster]));
  const conflicts = new Set(clusters.filter(cluster => cluster.creatorLabel === "父关系冲突").map(cluster => cluster.sessionExec.id));
  const syntheticRelations: Array<{ fromExecutionId: string; toExecutionId: string; kind: string }> = [
    ...relations,
    ...clusters.flatMap(cluster => {
      if (conflicts.has(cluster.sessionExec.id)) return [];
      const parentExecId = resolveSessionNodeId(clusterById, cluster.sessionExec.parentExecutionId ?? cluster.creatorSessionId);
      return parentExecId ? [{ fromExecutionId: parentExecId, toExecutionId: cluster.sessionExec.id, kind: "dispatch" }] : [];
    }),
  ];
  const sessionParents = resolveSessionParents(clusterIds, syntheticRelations);

  const captainId = resolveSessionNodeId(clusterById, mainSessionId) ?? clusters.find(cluster => cluster.isCaptain)?.sessionExec.id ?? null;

  // Match plan tasks to loaded session clusters (1 Plan -> N Multi-Agents).
  const sessionToPlanNodeId = new Map<string, string>();
  const sessionToTaskSummary = new Map<string, PlanTaskProgressSummary>();
  const taskNodeIdByPlanAndTask = new Map<string, string>();

  const sessionTitles: Record<string, string> = {};
  for (const cluster of clusters) {
    const title = readableLabel(cluster.sessionTitle === undefined ? cluster.title : cluster.sessionTitle);
    if (cluster.sessionExec.sessionId && title) {
      sessionTitles[cluster.sessionExec.sessionId] = title;
    }
  }
  const normalizedPlans = plans.map(plan => ({ rawPlan: plan, summary: summarizePlan(plan, mainSessionId ?? "", sessionTitles) }));
  for (const { rawPlan, summary } of normalizedPlans) {
    const planNodeId = `plan:${rawPlan.id}`;
    for (const task of summary.tasks) {
      const targetClusterId = resolveSessionNodeId(clusterById, task.sessionId)
        ?? clusters.find(cluster => cluster.planId === rawPlan.id && cluster.planTaskId === task.id)?.sessionExec.id
        ?? null;
      if (targetClusterId && !sessionToPlanNodeId.has(targetClusterId)) {
        sessionToPlanNodeId.set(targetClusterId, planNodeId);
        sessionToTaskSummary.set(targetClusterId, task);
        taskNodeIdByPlanAndTask.set(`${rawPlan.id}\0${task.id}`, targetClusterId);
      } else {
        taskNodeIdByPlanAndTask.set(`${rawPlan.id}\0${task.id}`, `plan-task:${rawPlan.id}:${task.id}`);
      }
    }
  }

  const items: TopologyItemData[] = [];
  const emittedNodeIds = new Set<string>();

  for (const cluster of clusters) {
    const execId = cluster.sessionExec.id;
    const planParentNode = sessionToPlanNodeId.get(execId);
    const parentId = planParentNode ?? sessionParents.get(execId) ?? null;
    items.push({
      kind: "session",
      id: execId,
      parentId,
      cluster,
      planTask: sessionToTaskSummary.get(execId),
    });
    emittedNodeIds.add(execId);
  }

  if (captainId) {
    items.push({ kind: "router", id: "router-hub", parentId: captainId });
    emittedNodeIds.add("router-hub");
  }

  // Emit L1 Plan nodes attached to their parent session (typically Main Agent / L0).
  const emittedPlans: Array<{ rawPlan: CollaborationPlan; summary: PlanSummary; planNodeId: string }> = [];
  for (const { rawPlan, summary } of normalizedPlans) {
    const ownerSessionExecId = resolveSessionNodeId(clusterById, rawPlan.parentSessionId) ?? captainId;
    if (!ownerSessionExecId || !emittedNodeIds.has(ownerSessionExecId)) continue;
    const planNodeId = `plan:${rawPlan.id}`;
    items.push({
      kind: "plan",
      id: planNodeId,
      parentId: ownerSessionExecId,
      plan: summary,
      rawPlan,
      multiAgentCount: summary.total,
    });
    emittedNodeIds.add(planNodeId);
    emittedPlans.push({ rawPlan, summary, planNodeId });
  }

  // If res-workflow tenure is active with 0 Plans and no child dispatches yet, surface explicit "Plan first, then Work" placeholder.
  if (showPlanGate && normalizedPlans.length === 0 && clusters.length <= 1 && captainId && emittedNodeIds.has(captainId)) {
    const awaitingId = `plan-awaiting:${captainId}`;
    items.push({ kind: "plan-awaiting", id: awaitingId, parentId: captainId });
    emittedNodeIds.add(awaitingId);
  }

  // Keep collapsed work in the step counts and filter its geometry separately.
  const dependencyEdges: TopologyDependencyEdge[] = [];
  const targetByItem = new Map<string, { key: string; decisionId?: string }>();
  for (const { rawPlan, summary, planNodeId } of emittedPlans) {
    rawPlan.tasks.forEach((rawTask, index) => {
      const taskSummary = summary.tasks[index]!;
      const key = `${rawPlan.id}\0${rawTask.id}`;
      const mappedId = taskNodeIdByPlanAndTask.get(key);
      if (!mappedId) return;
      if (!emittedNodeIds.has(mappedId) && mappedId.startsWith("plan-task:")) {
        items.push({
          kind: "plan-task",
          id: mappedId,
          parentId: planNodeId,
          planId: rawPlan.id,
          task: taskSummary,
          rawTask,
        });
        emittedNodeIds.add(mappedId);
      }
      targetByItem.set(mappedId, { key, decisionId: rawPlan.routerDecision?.decisionId });
      for (const depTaskId of rawTask.dependsOn ?? []) {
        const depNodeId = taskNodeIdByPlanAndTask.get(`${rawPlan.id}\0${depTaskId}`);
        if (depNodeId && depNodeId !== mappedId) {
          dependencyEdges.push({ id: `dep:${rawPlan.id}:${depTaskId}->${rawTask.id}`, fromId: depNodeId, toId: mappedId });
        }
      }
    });
  }

  // Inline L3 Subagent Roles and L4 Repeated Runs inside the main topology tree (never replaces canvas!).
  for (const cluster of clusters) {
    const sessionExecId = cluster.sessionExec.id;
    if (!emittedNodeIds.has(sessionExecId)) continue;
    if (cluster.childRoleGroups.length === 0) {
      if (!expandedSessionIds.has(sessionExecId)) continue;
      const emptyId = `subagent-empty:${sessionExecId}`;
      items.push({ kind: "subagent-empty", id: emptyId, parentId: sessionExecId, cluster });
      emittedNodeIds.add(emptyId);
      continue;
    }
    for (const group of cluster.childRoleGroups) {
      const roleNodeId = `subagent:${sessionExecId}:${group.roleName}`;
      const expandKey = `${sessionExecId}\0${group.roleName}`;
      items.push({
        kind: "subagent-role",
        id: roleNodeId,
        parentId: sessionExecId,
        sessionId: sessionExecId,
        group,
        expandKey,
      });
      emittedNodeIds.add(roleNodeId);

      if (group.executions.length > 1 && expandedRoleKeys.has(expandKey)) {
        group.executions.forEach((execution, index) => {
          const runId = `subagent-run:${sessionExecId}:${group.roleName}:${execution.id}`;
          items.push({
            kind: "subagent-run",
            id: runId,
            parentId: roleNodeId,
            sessionId: sessionExecId,
            group,
            execution,
            roundIndex: group.executions.length - index,
          });
          emittedNodeIds.add(runId);
        });
      }
    }
  }

  const decisions = routerDecisions(plans, routerState);
  const latestDecision = decisions[0] ?? null;
  const providerChannel = latestDecision?.providerChannel ?? routerState?.activeChannel ?? null;
  const byId = new Map(items.map(item => [item.id, item]));
  const prerequisites = new Map<string, string[]>();
  for (const edge of dependencyEdges) {
    if (!byId.has(edge.fromId)) continue;
    const ids = prerequisites.get(edge.toId) ?? [];
    ids.push(edge.fromId);
    prerequisites.set(edge.toId, ids);
  }

  const presentStages = new Set(items.map(itemStage));
  const stageSteps = new Map<string, number>(RESEARCH_STAGE_IDS.filter(stage => presentStages.has(stage)).map((stage, i) => [stage, i + 1]));
  const stepIndices = new Map<string, number>();
  const visiting = new Set<string>();
  const stepIndexOf = (item: TopologyItemData): number => {
    if (item.id === captainId) return 0;
    const saved = stepIndices.get(item.id);
    if (saved !== undefined) return saved;
    if (visiting.has(item.id)) return 1;
    visiting.add(item.id);
    const parent = item.parentId ? byId.get(item.parentId) : undefined;
    const parentStep = parent ? stepIndexOf(parent) : 0;
    const inheritStep = parent?.kind === "plan" || item.kind === "subagent-run";
    const dependencies = prerequisites.get(item.id) ?? [];
    const step = Math.max(1, stageSteps.get(itemStage(item) ?? "") ?? 1, parentStep + (inheritStep ? 0 : 1),
      ...dependencies.map(id => stepIndexOf(byId.get(id)!) + 1));
    visiting.delete(item.id);
    stepIndices.set(item.id, step);
    return step;
  };

  const hiddenItems = new Map<string, boolean>();
  const isHidden = (item: TopologyItemData): boolean => {
    const known = hiddenItems.get(item.id);
    if (known !== undefined) return known;
    hiddenItems.set(item.id, false);
    const parent = item.parentId ? byId.get(item.parentId) : undefined;
    const hidden = (item.kind === "subagent-role" && !expandedSessionIds.has(item.sessionId))
      || (parent?.kind === "plan" && collapsedPlanIds.has(parent.rawPlan.id))
      || Boolean(parent && isHidden(parent));
    hiddenItems.set(item.id, hidden);
    return hidden;
  };

  const routerStatus = latestDecision ? "done" : "idle";
  const topologyItems: TopologyItem[] = items.map(item => {
    const stepIndex = item.kind === "router" ? null : stepIndexOf(item);
    const stepLabel = stepIndex === null ? "旁观路由" : stepIndex === 0 ? "主控" : `步骤 ${stepIndex}`;
    const stage = itemStage(item);
    const agent = itemAgent(item, captainId, stale, routerStatus);
    const rawRole = agent.role;
    const role = researchRoleLabel(rawRole, roleLabel) || rawRole;
    const label = agent.label === rawRole ? role : agent.label;
    return { ...item, stepIndex, stepLabel, stageLabel: (stage && (STAGE_LABELS[stage] ?? readableLabel(stage))) || stepLabel,
      agent: { ...agent, role, rawRole, label: item.kind === "subagent-run" ? `${label} · 第 ${item.roundIndex} 次` : label },
      hidden: isHidden(item) };
  });
  const taskItems = topologyItems.filter(item => item.kind === "plan-task" || (item.kind === "session" && item.id !== captainId));
  const taskTitles = stripCommonTaskPrefix(taskItems.map(item => item.agent.label), projectFolder);
  for (const item of taskItems) item.compactTitle = taskTitles.get(item.agent.label);

  const stepSummaries = new Map<number, TopologyStep>();
  for (const { kind, stepIndex, stepLabel, agent } of topologyItems) {
    if (stepIndex === null) continue;
    const step = stepSummaries.get(stepIndex) ?? { index: stepIndex, label: stepLabel,
      activeCount: 0, queuedCount: 0, doneCount: 0, failedCount: 0, agents: [] };
    if (kind !== "plan" && kind !== "plan-awaiting" && kind !== "subagent-empty" && kind !== "subagent-run") {
      step.agents.push(agent);
      if (agent.status === "active") step.activeCount += 1;
      if (agent.status === "queued") step.queuedCount += 1;
      if (agent.status === "done") step.doneCount += 1;
      if (agent.status === "failed") step.failedCount += 1;
    }
    stepSummaries.set(stepIndex, step);
  }

  const decisionRank = new Map(decisions.map((decision, index) => [decision.decisionId, index]));
  const targetRank = (target: TopologyDispatchTarget) => decisionRank.get(target.decisionId ?? "") ?? decisions.length;
  const targets = topologyItems.flatMap((item): TopologyDispatchTarget[] => {
    const link = targetByItem.get(item.id);
    if (item.id === captainId || !captainId) return [];
    if (link) return [{ id: item.id, ...link, status: item.agent.status }];
    if (item.parentId === captainId && item.kind === "subagent-role") {
      const rootSessionId = clusterById.get(captainId)?.sessionExec.sessionId;
      const { latest } = item.group;
      const decision = decisions.find(row => row.sessionId === rootSessionId && latest.startedAt
        && row.decidedAt <= latest.startedAt && (row.route === "subagent_fanout" || row.route === "subagent_parallel")
        && row.suggestedUnits?.some(unit => unit.channel !== "multi_agent" && unit.role === item.group.roleName));
      return [{ id: item.id, key: `${item.id}:${latest.id}`, decisionId: decision?.decisionId, status: item.agent.status }];
    }
    if (item.parentId === captainId && item.kind === "session") {
      return [{ id: item.id, key: item.id, status: item.agent.status }];
    }
    return [];
  }).sort((a, b) => targetRank(a) - targetRank(b));
  const routerInfo: TopologyRouterInfo | null = captainId ? {
    activeModel: latestDecision?.routerModelObserved ?? routerState?.policyModels?.find(model => model.channel === providerChannel)?.id ?? null,
    providerChannel,
    fallbackChain: ["OC", "Sqface", "官方"],
    fallbackUsed: latestDecision?.fallbackUsed ?? false,
    attempts: latestDecision?.attempts ?? [],
    latestDecision,
    recentDecisions: decisions,
    dispatchedTargetIds: targets.map(target => target.id),
    targets,
  } : null;
  const commEdges = aggregateTopologyCommunications(communications, (sessionId, planId, taskId) =>
    (planId && taskId && taskNodeIdByPlanAndTask.get(`${planId}\0${taskId}`))
    || resolveSessionNodeId(clusterById, sessionId));

  return { items: topologyItems, dependencyEdges, routerInfo, commEdges,
    steps: [...stepSummaries.values()].sort((a, b) => a.index - b.index) };
}

// Keep the original export for callers outside the canvas.
export function layoutTopologyTree(
  items: ReadonlyArray<TopologyItem>,
  dependencyEdges: ReadonlyArray<TopologyDependencyEdge>,
  _viewportWidth?: number,
  _targetWidth?: number,
): TopologyScene {
  return layoutStagedTopology(items, dependencyEdges);
}

export function topologySceneSize(scene: Pick<TopologyScene, "width" | "height">): CanvasSize {
  return { width: scene.width, height: scene.height };
}
