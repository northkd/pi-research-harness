import type { DisplayCommItem } from "./ResearchCommunicationFeed.js";
import { readableLabel, researchRoleLabel } from "./research-agent-labels.js";
import {
  directSubagents, flowStatus, flowTenurePlans, isActiveSubagent, isSupervisorRole, memberFlowNode, researchWaves,
  shortTopicHeadline, supervisorFlowNode, taskFlowNode, taskKey, tenureTitles, waveSteps, type FlowNode, type ResearchWave,
} from "./research-flow-data.js";
import type { ResearchExecution } from "./research-projection.js";
import type { CollaborationCommunicationItem, CollaborationPlan, CollaborationSnapshot, CollaborationTenure } from "./use-research-collaboration.js";

export interface FlowAgent extends FlowNode {
  code?: string;
  sessionName?: string;
  layer: number;
  familyId: string;
  parentId?: string;
}

export interface FlowEdge {
  from: string;
  to: string;
  kind: "causal" | "branch" | "route" | "supervise" | "peer";
  active?: boolean;
  pigeon?: boolean;
}

export function isFlowAgentRunning(agent?: FlowAgent): boolean {
  if (!agent) return false;
  if (agent.kind === "supervisor" && agent.statusKey) {
    return agent.statusKey === "monitoring" || agent.statusKey === "provisioning";
  }
  return agent.tone === "in_progress";
}

export function isFlowAgentExited(agent?: FlowAgent): boolean {
  if (!agent) return true;
  if (agent.kind === "supervisor" && agent.statusKey) {
    return agent.statusKey === "retired" || agent.statusKey === "disabled" || agent.statusKey === "hibernated";
  }
  return agent.tone === "completed" || agent.tone === "failed" || agent.tone === "cancelled";
}

export function isFlowPartitionActive(partition: FlowPartition): boolean {
  if (partition.tenure?.status === "historical") return false;
  const workers = partition.agents.filter(agent => agent.id !== partition.main.id);
  if (workers.some(isFlowAgentRunning)) return true;
  if (partition.wave) {
    const status = partition.wave.plan.status;
    if (status === "running") return true;
    if (status === "completed" || status === "failed" || status === "blocked" || status === "cancelled") return false;
    if (workers.length > 0 && workers.every(isFlowAgentExited)) return false;
  }
  return isFlowAgentRunning(partition.main);
}

export interface FlowPartition {
  id: string;
  title: string;
  tenure?: CollaborationTenure;
  wave?: ResearchWave;
  main: FlowAgent;
  agents: FlowAgent[];
  edges: FlowEdge[];
}

function collect<K, V>(map: Map<K, V[]>, key: K, item: V) {
  const items = map.get(key);
  if (items) items.push(item);
  else map.set(key, [item]);
}

export const flowAgentLabel = (agent: FlowAgent) => agent.code ? `${agent.code} · ${agent.title}` : agent.title;

export function buildFlowPartitions(snapshot: CollaborationSnapshot, executions: readonly ResearchExecution[],
  sessionTitles: Readonly<Record<string, string>>, objective: string | null | undefined, stale: boolean): FlowPartition[] {
  const waves = researchWaves(snapshot, sessionTitles);
  const observe = new Map(executions.flatMap(row => row.kind === "pi-session" && row.sessionId ? [[row.sessionId, row] as const] : []));
  const currentTenure = snapshot.tenures.find(tenure => tenure.id === snapshot.currentTenureId && tenure.status === "current");
  const tenures = [currentTenure, ...snapshot.tenures.filter(tenure => tenure.status === "historical").sort((a, b) => b.ordinal - a.ordinal)];
  const placedWaves = new Set<string>();

  return tenures.flatMap(tenure => {
    const titles = tenureTitles(tenure, sessionTitles);
    const mainSessionId = tenure?.mainSessionId ?? snapshot.currentMainSessionId ?? undefined;
    const detached = new Set(tenure?.detachedSessionIds);
    const scopedPlans = tenure ? flowTenurePlans(snapshot, tenure) : [];
    const assigned = new Set(scopedPlans.flatMap(plan => plan.tasks.flatMap(task => task.sessionId ?? [])));
    const nested = new Map<string, CollaborationPlan[]>();
    for (const plan of scopedPlans) {
      if (plan.parentSessionId !== mainSessionId && !detached.has(plan.parentSessionId)) collect(nested, plan.parentSessionId, plan);
    }
    const tenureSupervision = snapshot.supervision && (
      snapshot.supervision.tenureId
        ? snapshot.supervision.tenureId === tenure?.id
        : tenure?.status !== "historical"
    ) ? snapshot.supervision : null;
    const members = new Set(tenure?.sessionIds.filter(id => !detached.has(id)));
    const supervisorIds: string[] = [];
    const supervisorIdSet = new Set<string>();
    const registerSupervisor = (sid?: string | null) => {
      if (!sid || sid === mainSessionId || detached.has(sid) || assigned.has(sid) || supervisorIdSet.has(sid)) return;
      supervisorIdSet.add(sid);
      supervisorIds.push(sid);
    };
    for (const id of members) {
      if (isSupervisorRole(tenure?.snapshots[id]?.role) || tenureSupervision?.supervisorSessionId === id) {
        registerSupervisor(id);
      }
    }
    if (tenureSupervision?.enabled && tenureSupervision.supervisorSessionId) {
      registerSupervisor(tenureSupervision.supervisorSessionId);
    }
    const unassigned = new Map<string, string[]>();
    for (const id of members) {
      if (id === mainSessionId || assigned.has(id) || supervisorIdSet.has(id)) continue;
      const parent = tenure?.snapshots[id]?.parentSessionId;
      const owner = parent && parent !== id && members.has(parent) ? parent : mainSessionId;
      if (owner) collect(unassigned, owner, id);
    }
    const executionFor = (id: string) => tenure?.status === "historical" ? undefined : observe.get(id);
    const mainExecution = mainSessionId ? executionFor(mainSessionId) : undefined;
    const member = mainSessionId ? tenure?.snapshots[mainSessionId] : undefined;
    const mainName = mainSessionId ? readableLabel(titles[mainSessionId]) || "研究主会话" : "等待绑定主会话";
    const tenureWaves = waves.filter(wave => wave.tenure.id === tenure?.id && !placedWaves.has(wave.plan.id));
    for (const wave of tenureWaves) placedWaves.add(wave.plan.id);
    const runsByParent = new Map<string, FlowNode[]>();

    return (tenureWaves.length ? tenureWaves : [undefined]).map((wave, waveIndex) => {
      const id = wave?.plan.id ?? `${tenure?.id ?? "current"}:unplanned`;
      const title = wave ? shortTopicHeadline(wave.title) : tenure?.status === "historical" ? mainName : "待派发首轮研究计划";
      const mainId = `main:${id}`;
      const main: FlowAgent = {
        id: mainId, familyId: mainId, layer: 0, code: wave?.code, kind: "main",
        title: `主控 · ${mainName}`, sessionName: mainName,
        sessionId: mainSessionId, tenureId: tenure?.id, planId: wave?.plan.id,
        role: researchRoleLabel(member?.role || mainExecution?.role) || "主控协调",
        ...flowStatus(member?.status ?? (stale && mainExecution?.source === "observation" ? "stale" : mainExecution?.status ?? "unknown")),
        model: mainExecution?.observedModel || member?.model, requestedModel: mainExecution?.requestedModel || member?.requestedModel,
        tier: mainExecution?.modelTier ?? member?.modelTier, evidence: mainExecution?.evidence,
        summary: wave?.plan.error || (wave ? `${wave.title} · ${wave.completed}/${wave.effectiveTotal} 项完成`
          : (tenure?.status !== "historical" && objective) || (mainSessionId ? "主会话已绑定，等待提交首轮计划。" : "选定主会话后即可派发计划。")),
        detail: wave?.title || (tenure?.status !== "historical" ? objective ?? undefined : undefined),
      };
      const agents = [main];
      const edges: FlowEdge[] = [];
      const expanded = new Set<string>();

      function addTasks(plan: CollaborationPlan, parent: FlowAgent, offset = 0) {
        const root = parent === main;
        const scopedTaskId = (taskId: string) => JSON.stringify([id, plan.id, taskId]);
        const layers = root ? new Map(waveSteps(plan.tasks).flatMap((step, index) => step.map(task => [task.id, index + 1] as const))) : undefined;
        const taskIds = new Set(plan.tasks.map(task => task.id));
        for (const [index, task] of plan.tasks.entries()) {
          const sessionId = task.sessionId;
          const removed = Boolean(sessionId && detached.has(sessionId));
          const execution = sessionId && !removed ? executionFor(sessionId) : undefined;
          const taskNode = taskFlowNode(plan, task, titles, execution, sessionId ? tenure?.snapshots[sessionId] : undefined);
          const agentId = scopedTaskId(task.id);
          const agent: FlowAgent = {
            ...taskNode, id: agentId, code: parent.code && `${parent.code}.${offset + index + 1}`,
            sessionName: sessionId ? readableLabel(titles[sessionId]) || undefined : undefined,
            parentId: parent.id, tenureId: tenure?.id, familyId: root ? agentId : parent.familyId,
            layer: layers?.get(task.id) ?? parent.layer,
          };
          if (removed) Object.assign(agent, { sessionId: undefined, status: "已解除关联", tone: "idle" });
          agents.push(agent);
          const dependencies = (task.dependsOn ?? []).filter(key => key !== task.id && taskIds.has(key));
          if (dependencies.length) {
            for (const dependency of new Set(dependencies)) edges.push({ from: scopedTaskId(dependency), to: agent.id, kind: "causal" });
          } else {
            edges.push({ from: parent.id, to: agent.id, kind: root ? "causal" : "branch" });
          }
          addChildren(agent);
        }
        return offset + plan.tasks.length;
      }

      function addChildren(parent: FlowAgent, offset = 0) {
        const sessionId = parent.sessionId;
        if (!sessionId || expanded.has(sessionId)) return;
        expanded.add(sessionId);
        for (const plan of nested.get(sessionId) ?? []) offset = addTasks(plan, parent, offset);
        for (const childSessionId of unassigned.get(sessionId) ?? []) {
          const child = tenure && memberFlowNode(childSessionId, tenure, titles, executionFor(childSessionId));
          if (!child) continue;
          const agent: FlowAgent = {
            ...child, id: `${id}:${child.id}`, code: parent.code && `${parent.code}.${++offset}`,
            sessionName: readableLabel(titles[childSessionId]) || undefined,
            parentId: parent.id, familyId: parent === main ? `${id}:${child.id}` : parent.familyId,
            layer: parent === main ? 1 : parent.layer,
          };
          agents.push(agent);
          edges.push({ from: parent.id, to: agent.id, kind: "branch" });
          addChildren(agent);
        }
        let subagents = runsByParent.get(sessionId);
        if (!subagents) {
          subagents = directSubagents(snapshot, executions, tenure, sessionId, executionFor(sessionId));
          runsByParent.set(sessionId, subagents);
        }
        for (const sub of subagents) {
          const agentId = `${parent.id}:${sub.id}`;
          agents.push({ ...sub, id: agentId, code: parent.code, parentId: parent.id, layer: parent.layer, familyId: parent.familyId });
          edges.push({ from: parent.id, to: agentId, kind: "branch" });
        }
      }

      if (wave) addTasks(wave.plan, main);
      // The latest wave owns tenure-wide sessions without a recorded Plan.
      if (waveIndex === 0) addChildren(main, wave?.plan.tasks.length);
      return { id, title, tenure, wave, main, agents, edges };
    });
  });
}

/** Tenure-persistent supervision agents rendered in the global control zone alongside the router. */
export function flowSupervisors(
  snapshot: CollaborationSnapshot,
  executions: readonly ResearchExecution[],
  sessionTitles: Readonly<Record<string, string>>,
  scope: readonly FlowPartition[],
): FlowAgent[] {
  const observe = new Map(executions.flatMap(row => row.kind === "pi-session" && row.sessionId ? [[row.sessionId, row] as const] : []));
  const result: FlowAgent[] = [];
  const seenTenures = new Set<string>();
  const seenAgents = new Set<string>();

  for (const partition of scope) {
    const tenure = partition.tenure;
    const tenureKey = tenure?.id ?? "current";
    if (seenTenures.has(tenureKey)) continue;
    seenTenures.add(tenureKey);

    const titles = tenureTitles(tenure, sessionTitles);
    const mainSessionId = tenure?.mainSessionId ?? snapshot.currentMainSessionId ?? undefined;
    const detached = new Set(tenure?.detachedSessionIds);
    const scopedPlans = tenure ? flowTenurePlans(snapshot, tenure) : [];
    const assigned = new Set(scopedPlans.flatMap(plan => plan.tasks.flatMap(task => task.sessionId ?? [])));
    const tenureSupervision = snapshot.supervision && (
      snapshot.supervision.tenureId
        ? snapshot.supervision.tenureId === tenure?.id
        : tenure?.status !== "historical"
    ) ? snapshot.supervision : null;

    const supervisorIds: string[] = [];
    const addSupervisorId = (sid?: string | null) => {
      if (!sid || sid === mainSessionId || detached.has(sid) || assigned.has(sid) || supervisorIds.includes(sid)) return;
      supervisorIds.push(sid);
    };
    for (const id of tenure?.sessionIds ?? []) {
      if (detached.has(id)) continue;
      if (isSupervisorRole(tenure?.snapshots[id]?.role) || tenureSupervision?.supervisorSessionId === id) {
        addSupervisorId(id);
      }
    }
    if (tenureSupervision?.enabled && tenureSupervision.supervisorSessionId) {
      addSupervisorId(tenureSupervision.supervisorSessionId);
    }

    for (const supId of supervisorIds) {
      const key = `${tenureKey}:${supId}`;
      if (seenAgents.has(key)) continue;
      seenAgents.add(key);
      const matchedSupervision = tenureSupervision
        && (!tenureSupervision.supervisorSessionId || tenureSupervision.supervisorSessionId === supId)
        ? tenureSupervision
        : null;
      const execution = tenure?.status === "historical" ? undefined : observe.get(supId);
      const supNode = supervisorFlowNode(supId, tenure, titles, execution, matchedSupervision);
      const agentId = `supervisor:${tenureKey}:${supId}`;
      result.push({
        ...supNode,
        id: agentId,
        code: "监督",
        sessionName: readableLabel(titles[supId]) || undefined,
        tenureId: tenure?.id,
        familyId: agentId,
        layer: 0,
      });
    }
  }
  return result;
}

export function scopeFlowPartitions(scope: readonly FlowPartition[]): FlowPartition[] {
  if (scope.length <= 1) return [...scope];
  const seenSupervisors = new Set<string>();
  return scope.map(partition => {
    const removed = new Set<string>();
    const kept = partition.agents.filter(agent => {
      if (agent.kind === "supervisor") {
        const key = `${partition.tenure?.id ?? ""}:${agent.sessionId ?? agent.id}`;
        if (seenSupervisors.has(key)) {
          removed.add(agent.id);
          return false;
        }
        seenSupervisors.add(key);
      }
      return true;
    });
    if (!removed.size) return partition;
    const keptIds = new Set(kept.map(agent => agent.id));
    const agents = kept.filter(agent => !agent.parentId || keptIds.has(agent.parentId));
    const finalIds = new Set(agents.map(agent => agent.id));
    const edges = partition.edges.filter(edge => finalIds.has(edge.from) && finalIds.has(edge.to));
    return { ...partition, agents, edges };
  });
}

export function flowAttachments(partitions: readonly FlowPartition[]) {
  const children = new Map<string, FlowAgent[]>();
  const subagents = new Map<string, FlowAgent[]>();
  for (const partition of partitions) {
    for (const agent of partition.agents) {
      if (agent.parentId) collect(agent.kind === "sub" ? subagents : children, agent.parentId, agent);
    }
  }
  return { children, subagents };
}

export function recentFlowSubagents(subagents: readonly FlowAgent[]) {
  return [...subagents.filter(isActiveSubagent), ...subagents.filter(agent => !isActiveSubagent(agent)).slice(0, 8)];
}

function buildEndpointIndex(partitions: readonly FlowPartition[], externalAgents: readonly FlowAgent[]) {
  const tasks = new Map<string, string[]>();
  const sessions = new Map<string, string[]>();
  const frames = new Map<string, string>();
  for (const agent of externalAgents) {
    frames.set(agent.id, "__control__");
    if (agent.sessionId) collect(sessions, agent.sessionId, agent.id);
  }
  for (const partition of partitions) {
    for (const agent of partition.agents) {
      frames.set(agent.id, partition.id);
      if (agent.sessionId) collect(sessions, agent.sessionId, agent.id);
      if (agent.planId && agent.taskId) collect(tasks, taskKey(agent.planId, agent.taskId), agent.id);
    }
  }
  const endpoint = (planId: string | null | undefined, taskId: string | null | undefined, sessionId: string) => {
    if (!planId || !taskId) return sessions.get(sessionId) ?? [];
    return tasks.get(taskKey(planId, taskId)) ?? [];
  };
  return { sessions, frames, endpoint };
}

export const flowEdgePairKey = (a: string, b: string) => JSON.stringify([a, b].sort());

export function flowCommunicationPairs(
  partitions: readonly FlowPartition[],
  communications: readonly DisplayCommItem[],
  records: readonly CollaborationCommunicationItem[],
  externalAgents: readonly FlowAgent[] = [],
) {
  const { sessions, frames, endpoint } = buildEndpointIndex(partitions, externalAgents);
  const metadata = new Map(records.map(row => [row.id, row]));
  const pairs = new Set<string>();
  const pendingPairs = new Set<string>();
  for (const row of communications) {
    const ref = metadata.get(row.id);
    const from = endpoint(ref?.sourcePlanId, ref?.sourceTaskId, row.fromId);
    const to = row.isBroadcast
      ? row.highlightIds.filter(id => id !== row.fromId).flatMap(id => sessions.get(id) ?? [])
      : endpoint(ref?.targetPlanId, ref?.targetTaskId, row.toId);
    if (!from.length || !to.length) continue;
    for (const source of from) {
      const sourceFrame = frames.get(source);
      for (const target of to) {
        if (target === source) continue;
        const targetFrame = frames.get(target);
        if (sourceFrame !== "__control__" && targetFrame !== "__control__" && sourceFrame !== targetFrame && !row.crossPlan) {
          continue;
        }
        const key = flowEdgePairKey(source, target);
        pairs.add(key);
        if (row.pendingRequest) pendingPairs.add(key);
      }
    }
  }
  return { pairs, pendingPairs };
}

export function flowPeerLinks(partitions: readonly FlowPartition[], peers: readonly DisplayCommItem[],
  records: readonly CollaborationCommunicationItem[], externalAgents: readonly FlowAgent[] = []) {
  const { sessions, frames, endpoint } = buildEndpointIndex(partitions, externalAgents);
  const metadata = new Map(records.map(row => [row.id, row]));
  const edges = new Map<string, FlowEdge>();
  const related = new Map<string, DisplayCommItem[]>();
  for (const row of peers) {
    const ref = metadata.get(row.id);
    const from = endpoint(ref?.sourcePlanId, ref?.sourceTaskId, row.fromId);
    const to = row.isBroadcast ? row.highlightIds.filter(id => id !== row.fromId).flatMap(id => sessions.get(id)?.slice(0, 1) ?? [])
      : endpoint(ref?.targetPlanId, ref?.targetTaskId, row.toId);
    for (const id of new Set([...from, ...to])) collect(related, id, row);
    if (!from[0] || !to[0]) continue;
    const sourceFrames = new Set(from.map(id => frames.get(id)));
    const targets = row.isBroadcast ? to : [to.find(id => sourceFrames.has(frames.get(id))) ?? to[0]];
    for (const target of targets) {
      const source = from.find(id => frames.get(id) === frames.get(target)) ?? from[0];
      if (target === source) continue;
      const key = flowEdgePairKey(source, target);
      if (!edges.has(key)) edges.set(key, { from: source, to: target, kind: "peer" });
    }
  }
  return { edges: [...edges.values()], related };
}

export function filterCommunicationsForScope(
  rows: readonly DisplayCommItem[],
  records: readonly CollaborationCommunicationItem[],
  scope: readonly FlowPartition[],
  externalAgents: readonly FlowAgent[] = [],
): DisplayCommItem[] {
  const planIds = new Set<string>();
  const nonMainSessionIds = new Set<string>();
  const mainSessionIds = new Set<string>();
  const tenureWindows: Array<{ start: number; end: number }> = [];
  let hasUnplanned = false;

  for (const agent of externalAgents) {
    if (agent.sessionId) nonMainSessionIds.add(agent.sessionId);
  }

  for (const partition of scope) {
    if (partition.wave) planIds.add(partition.wave.plan.id);
    else hasUnplanned = true;
    if (partition.tenure) {
      const start = Date.parse(partition.tenure.startedAt ?? "") || 0;
      const end = partition.tenure.endedAt ? Date.parse(partition.tenure.endedAt) || Infinity : Infinity;
      tenureWindows.push({ start, end });
    }
    if (partition.main.sessionId) mainSessionIds.add(partition.main.sessionId);
    for (const agent of partition.agents) {
      if (agent.planId) planIds.add(agent.planId);
      if (agent.sessionId && agent.id !== partition.main.id) nonMainSessionIds.add(agent.sessionId);
    }
  }

  const metadata = new Map(records.map(item => [item.id, item]));
  return rows.filter(row => {
    const ref = metadata.get(row.id);
    const sourcePlan = ref?.sourcePlanId ?? undefined;
    const targetPlan = ref?.targetPlanId ?? undefined;
    if (sourcePlan || targetPlan) {
      if ((sourcePlan && planIds.has(sourcePlan)) || (targetPlan && planIds.has(targetPlan))) return true;
      if (row.isBroadcast && row.highlightIds.some(id => nonMainSessionIds.has(id))) return true;
      return false;
    }
    const participants = [row.fromId, row.toId, ...row.highlightIds].filter(Boolean);
    if (participants.some(id => nonMainSessionIds.has(id))) return true;
    if (hasUnplanned && participants.some(id => mainSessionIds.has(id))) {
      const ts = Date.parse(row.createdAt ?? "") || 0;
      if (!tenureWindows.length || !ts) return true;
      return tenureWindows.some(({ start, end }) => ts >= start && ts < end);
    }
    return false;
  });
}
