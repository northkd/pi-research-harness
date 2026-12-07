import type { ResearchBlackboardEntry, ResearchRouterState } from "@blackbelt-technology/pi-dashboard-shared/res-workflow.js";
import type { ResearchModelTier } from "@blackbelt-technology/pi-dashboard-shared/research-session.js";
import { routerChannelLabel, routerRouteLabel, type ResearchRouterDecision } from "./ResearchCommunicationFeed.js";
import { cleanTaskHeadline, readableLabel, researchQueueWaitReasons, researchRoleLabel, resolveAgentLabel } from "./research-agent-labels.js";
import { planTaskStatusMeta, summarizePlan, tenurePlans } from "./research-plan-topology.js";
import type { ResearchExecution } from "./research-projection.js";
import type { CollaborationPlan, CollaborationPlanTask, CollaborationSnapshot, CollaborationTenure, SupervisionSnapshot, SupervisionStatus } from "./use-research-collaboration.js";
import { researchStatusLabel } from "./ResearchAgentDetail.js";

export interface FlowNode {
  id: string;
  kind: "main" | "router" | "multi" | "sub" | "supervisor";
  title: string;
  role: string;
  status: string;
  statusKey?: string;
  statusLabel?: string;
  tone: ReturnType<typeof planTaskStatusMeta>["tone"] | "idle";
  summary: string;
  detail?: string;
  model?: string | null;
  requestedModel?: string | null;
  channel?: string;
  routerDecision?: ResearchRouterDecision;
  supervision?: SupervisionSnapshot | null;
  tier?: ResearchModelTier;
  sessionId?: string;
  planId?: string;
  taskId?: string;
  tenureId?: string;
  evidence?: readonly string[];
}

export interface ResearchWave {
  plan: CollaborationPlan;
  title: string;
  code: string;
  completed: number;
  effectiveTotal: number;
  tenure: CollaborationTenure;
}

const dated = (value?: string) => Date.parse(value ?? "") || 0;

export function shortTopicHeadline(text: string) {
  const title = text.match(/^[^|｜]{1,14}\s*[|｜]\s*(.+)$/)?.[1]?.trim();
  return title && /[\p{L}\p{N}]/u.test(title) ? title : text;
}

export function isActiveSubagent({ tone }: FlowNode) {
  return tone === "in_progress" || tone === "queued" || tone === "blocked";
}

export function tenureTitles(tenure: CollaborationTenure | undefined, titles: Readonly<Record<string, string>>) {
  if (!tenure) return titles;
  const scoped = { ...titles };
  for (const [id, member] of Object.entries(tenure.snapshots)) {
    const title = readableLabel(member.title);
    if (title) scoped[id] = title;
  }
  return scoped;
}

export function collaborationSessionTitles(snapshot: CollaborationSnapshot | null) {
  const titles: Record<string, string> = {};
  for (const tenure of snapshot?.tenures ?? []) {
    for (const [id, member] of Object.entries(tenure.snapshots ?? {})) {
      const title = readableLabel(member.title);
      if (title) titles[id] = title;
    }
  }
  return titles;
}

export function flowTenurePlans(snapshot: CollaborationSnapshot, tenure: CollaborationTenure) {
  return tenurePlans(snapshot, tenure).filter(plan => plan.tenureId || !plan.createdAt || (
    dated(plan.createdAt) >= dated(tenure.startedAt) && (!tenure.endedAt || dated(plan.createdAt) < dated(tenure.endedAt))
  ));
}

export function mainWavePlans(snapshot: CollaborationSnapshot, tenure?: CollaborationTenure) {
  const plans = tenure ? flowTenurePlans(snapshot, tenure) : snapshot.plans;
  const main = tenure?.mainSessionId ?? snapshot.currentMainSessionId;
  return main ? plans.filter(plan => plan.parentSessionId === main) : plans;
}

export function researchWaves(snapshot: CollaborationSnapshot, titles: Readonly<Record<string, string>>): ResearchWave[] {
  return snapshot.tenures.filter(tenure => tenure.status !== "removed").flatMap(tenure => {
    const labels = tenureTitles(tenure, titles);
    const plans = mainWavePlans(snapshot, tenure)
      .sort((a, b) => dated(b.createdAt) - dated(a.createdAt));
    return plans.map((plan, index): ResearchWave => {
      const summary = summarizePlan(plan, tenure.mainSessionId, labels, Infinity);
      return { plan, title: summary.label, code: `Plan${plans.length - index}`,
        completed: summary.completed, effectiveTotal: summary.effectiveTotal, tenure };
    });
  }).sort((a, b) => dated(b.plan.createdAt) - dated(a.plan.createdAt));
}

export function waveSteps(tasks: readonly CollaborationPlanTask[]): CollaborationPlanTask[][] {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  function depth(task: CollaborationPlanTask): number {
    const known = depths.get(task.id);
    if (known !== undefined) return known;
    if (visiting.has(task.id)) return -1;
    visiting.add(task.id);
    let level = 0;
    for (const id of task.dependsOn ?? []) {
      const dependency = byId.get(id);
      if (dependency) level = Math.max(level, depth(dependency) + 1);
    }
    visiting.delete(task.id);
    depths.set(task.id, level);
    return level;
  }
  const steps: CollaborationPlanTask[][] = [];
  for (const task of tasks) (steps[depth(task)] ??= []).push(task);
  return steps;
}

const SUPERVISION_STATUS_TONES: Record<SupervisionStatus, FlowNode["tone"]> = {
  provisioning: "queued",
  monitoring: "in_progress",
  standby: "idle",
  hibernated: "idle",
  waiting_external: "queued",
  escalated: "blocked",
  stalled: "failed",
  retired: "completed",
  disabled: "idle",
};

export function isSupervisorRole(role?: string | null): boolean {
  return researchRoleLabel(role) === "主线监督";
}

export function isSupervisionStatus(status?: string | null): status is SupervisionStatus {
  return Boolean(status && Object.hasOwn(SUPERVISION_STATUS_TONES, status));
}

export function supervisionFlowStatus(status: SupervisionStatus) {
  const label = researchStatusLabel(status);
  return {
    status: label,
    statusKey: status,
    statusLabel: label,
    tone: SUPERVISION_STATUS_TONES[status],
  };
}

export function flowStatus(status: string, error?: string): Pick<FlowNode, "status" | "tone" | "statusKey" | "statusLabel"> {
  if (status === "stale") return { status: "观测已过期", tone: "idle" as const };
  if (isSupervisionStatus(status)) return supervisionFlowStatus(status);
  const meta = planTaskStatusMeta(status === "released" ? "ended" : status, error);
  const known = researchStatusLabel(status);
  return {
    status: meta.tone === "cancelled" || known === status ? meta.label : known,
    tone: ["idle", "unknown", "ready", "registered", "paused"].includes(status) ? "idle" as const : meta.tone,
  };
}

export const taskKey = (planId: string, taskId: string) => JSON.stringify([planId, taskId]);

export function taskFlowNode(plan: CollaborationPlan, task: CollaborationPlanTask, titles: Readonly<Record<string, string>>,
  execution?: ResearchExecution, member?: CollaborationTenure["snapshots"][string]): FlowNode {
  const role = researchRoleLabel(task.role) || "协作者";
  const status = flowStatus(task.status, task.error);
  return {
    id: taskKey(plan.id, task.id), kind: "multi", role, title: shortTopicHeadline(cleanTaskHeadline(task, titles)) || role, ...status,
    summary: task.resultSummary?.trim() || task.summary?.trim() || task.error || (task.waitingReason && (researchQueueWaitReasons[task.waitingReason] ?? task.waitingReason))
      || execution?.summary || execution?.error || execution?.output || status.status,
    detail: task.task, model: execution?.observedModel || member?.model,
    requestedModel: task.requestedModel || member?.requestedModel || execution?.requestedModel,
    tier: task.modelTier ?? member?.modelTier ?? execution?.modelTier,
    sessionId: task.sessionId, planId: plan.id, taskId: task.id, tenureId: plan.tenureId,
    evidence: [...(task.evidence ?? []), ...(execution?.evidence ?? [])],
  };
}

export function memberFlowNode(sessionId: string, tenure: CollaborationTenure, titles: Readonly<Record<string, string>>,
  execution?: ResearchExecution): FlowNode {
  const member = tenure.snapshots[sessionId];
  const role = researchRoleLabel(member?.role ?? execution?.role) || "协作者";
  const taskTitle = cleanTaskHeadline({ task: member?.task, sessionId }, titles);
  const status = flowStatus(member?.status ?? execution?.status ?? "unknown");
  return {
    id: `member:${sessionId}`, kind: "multi", role, sessionId, tenureId: tenure.id,
    title: shortTopicHeadline(taskTitle || resolveAgentLabel({ sessionTitles: titles }, { sessionId, taskId: member?.taskId, role: member?.role })),
    ...status, summary: execution?.summary || execution?.error || status.status, detail: member?.task,
    model: execution?.observedModel || member?.model, requestedModel: member?.requestedModel || execution?.requestedModel,
    tier: member?.modelTier ?? execution?.modelTier, evidence: execution?.evidence,
  };
}

export function supervisorFlowNode(
  sessionId: string,
  tenure: CollaborationTenure | undefined,
  titles: Readonly<Record<string, string>>,
  execution?: ResearchExecution,
  supervision?: SupervisionSnapshot | null,
): FlowNode {
  const member = tenure?.snapshots[sessionId];
  const role = researchRoleLabel(member?.role ?? execution?.role) || "主线监督";
  const explicitTitle = readableLabel(titles[sessionId]);
  const title = explicitTitle ? shortTopicHeadline(explicitTitle) : "主线监督";
  const status = supervision
    ? supervisionFlowStatus(supervision.status)
    : flowStatus(member?.status ?? execution?.status ?? (tenure?.status === "historical" ? "retired" : "standby"));
  const summary = supervision?.diagnosis?.summary?.trim()
    || (supervision?.status === "stalled" ? supervision.fusedReason?.trim() : undefined)
    || (supervision?.status === "waiting_external" ? supervision.externalWaitReason?.trim() : undefined)
    || supervision?.fusedReason?.trim()
    || execution?.summary
    || execution?.error
    || status.status;
  return {
    id: `supervisor:${sessionId}`,
    kind: "supervisor",
    role,
    title,
    sessionId,
    tenureId: tenure?.id,
    ...status,
    supervision: supervision ?? null,
    summary,
    detail: member?.task || "跨 Plan 持续巡检当前主线进展，识别停滞与外部等待并在必要时介入协同。",
    model: execution?.observedModel || member?.model,
    requestedModel: member?.requestedModel || execution?.requestedModel,
    tier: member?.modelTier ?? execution?.modelTier,
    evidence: [...(supervision?.diagnosis?.evidence ?? []), ...(execution?.evidence ?? [])],
  };
}

export function routerFlowNode(state: ResearchRouterState | null | undefined, tenure: CollaborationTenure | undefined,
  wave: ResearchWave | undefined): FlowNode {
  const records = [...(state?.recentDecisions ?? []), ...(state?.latestDecision ? [state.latestDecision] : [])];
  const latest = records.filter(row => !tenure || (
    tenure.sessionIds.includes(row.sessionId) && dated(row.decidedAt) >= dated(tenure.startedAt)
    && (!tenure.endedAt || dated(row.decidedAt) < dated(tenure.endedAt))
  )).sort((a, b) => dated(b.decidedAt) - dated(a.decidedAt))[0];
  const linked = wave?.plan.routerDecision;
  const planDecision = linked && (records.find(row => row.decisionId === linked.decisionId) ?? linked);
  const decision: ResearchRouterDecision | undefined = tenure?.status === "historical" ? planDecision ?? latest : latest ?? planDecision;
  const channel = decision?.providerChannel ?? (tenure?.status !== "historical" ? state?.activeChannel : undefined);
  const configured = tenure?.status !== "historical" ? state?.policyModels.find(model => model.channel === channel) ?? state?.policyModels[0] : undefined;
  const model = decision?.routerModelObserved;
  const requestedModel = decision?.routerModelRequested || configured?.id;
  const channelName = channel ? routerChannelLabel(channel) : configured ? routerChannelLabel(configured.channel) : undefined;
  const decisionMetadata = decision ? [routerRouteLabel(decision.route), `${decision.latencyMs} 毫秒`, decision.fallbackUsed ? "已回退" : undefined].filter(Boolean).join(" · ") : undefined;
  return {
    id: "router", kind: "router", title: "旁观路由小模型", role: "旁听分流",
    status: decision ? "已判定" : "就绪", tone: decision ? "completed" : "idle", model, requestedModel, channel: channelName, routerDecision: decision,
    summary: decision ? [decisionMetadata, readableLabel(decision.reason)].filter(Boolean).join(" · ") : "分流器已就绪，等待主控派发任务。",
    detail: channelName ? `${channelName} 通道${decisionMetadata ? ` · ${decisionMetadata}` : ""}` : "旁听主会话，判断任务适合直接执行、子代理分担，还是派发独立协作会话。",
  };
}

function nativeIds(row: { id?: string; nativeRunId?: string; requestId?: string }) {
  return [row.id, row.nativeRunId, row.requestId].filter((id): id is string => Boolean(id));
}

function cleanSubagentText(text: string) {
  return text.replace(/[*`]/g, "").trim().replace(/^(?:(?:Task|任务)\s*[:：]\s*)+/i, "");
}

function subagentTakeaway(sources: readonly (string | undefined)[]) {
  for (const source of sources) {
    const lines = source?.split(/\r?\n/).flatMap(line => {
      if (line.trimStart().startsWith("```")) return [];
      const text = cleanSubagentText(line);
      return /[\p{L}\p{N}]/u.test(text) && !/^error\s*[:：]\s*none$/i.test(text) ? [text] : [];
    });
    if (lines?.length) {
      const text = lines.join("\n");
      if (text === "heartbeat-missing") return "心跳超时";
      return researchQueueWaitReasons[text] ?? researchStatusLabel(text);
    }
  }
}

export function directSubagents(snapshot: CollaborationSnapshot | null, executions: readonly ResearchExecution[],
  tenure: CollaborationTenure | undefined, parentId: string, parentExecution?: ResearchExecution): FlowNode[] {
  const observed = executions.filter(row => row.kind === "native-subagent"
    && (row.parentExecutionId ? [parentExecution?.id, `session-${parentId}`, parentId].includes(row.parentExecutionId) : row.sessionId === parentId)
    && (!row.startedAt || !tenure || (dated(row.startedAt) >= dated(tenure.startedAt) && (!tenure.endedAt || dated(row.startedAt) < dated(tenure.endedAt))))
    && (!tenure?.endedAt || Boolean(row.startedAt)));
  const queued = (snapshot?.nativeQueue ?? []).filter(row =>
    (row.tenureId ? row.tenureId === tenure?.id : tenure?.status !== "historical")
    && (row.parentSessionId || tenure?.mainSessionId || snapshot?.currentMainSessionId) === parentId);
  const runs = [
    ...observed.map(row => {
      const role = researchRoleLabel(row.role) || "子代理";
      const status = flowStatus(row.status, row.error);
      const node: FlowNode = { id: `native:${row.id}`, kind: "sub", role, ...status,
        title: shortTopicHeadline(cleanTaskHeadline({ task: cleanSubagentText(row.prompt ?? "") })) || role,
        summary: subagentTakeaway([row.summary, row.error, row.output, ...(row.recentOutput?.slice().reverse() ?? [])]) || status.status,
        detail: row.prompt, model: row.observedModel, requestedModel: row.requestedModel, tier: row.modelTier, evidence: row.evidence };
      return { node, ids: nativeIds(row), observed: true, at: dated(row.endedAt) || dated(row.lastActivityAt) || dated(row.startedAt) };
    }),
    ...queued.map((row, index) => {
      const role = researchRoleLabel(row.role) || "子代理";
      const status = flowStatus(row.status);
      const node: FlowNode = { id: `native-queue:${row.id ?? row.requestId ?? row.nativeRunId ?? index}`, kind: "sub", role, ...status,
        title: shortTopicHeadline(cleanTaskHeadline({ task: cleanSubagentText(row.task ?? "") })) || role,
        summary: subagentTakeaway([row.queueReason]) || status.status,
        detail: row.task, model: row.model };
      return { node, ids: nativeIds(row), observed: false, at: dated(row.releasedAt) || dated(row.updatedAt) || dated(row.startedAt) || dated(row.createdAt) };
    }),
  ];
  const seen = new Set<string>();
  return runs.sort((a, b) => Number(b.observed) - Number(a.observed) || b.at - a.at)
    .filter(({ ids }) => {
      const duplicate = ids.some(id => seen.has(id));
      for (const id of ids) seen.add(id);
      return !duplicate;
    })
    .sort((a, b) => Number(isActiveSubagent(b.node)) - Number(isActiveSubagent(a.node)) || b.at - a.at)
    .map(({ node }) => node);
}

export function blackboardForNode(node: FlowNode, blackboard: readonly ResearchBlackboardEntry[]) {
  return blackboard.filter(entry => entry.taskId && entry.planId
    ? entry.taskId === node.taskId && entry.planId === node.planId
    : Boolean(node.sessionId && entry.authorSessionId === node.sessionId && (!entry.planId || entry.planId === node.planId)));
}
