import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Icon } from "@mdi/react";
import { mdiAccountGroup, mdiChevronDown, mdiChevronRight, mdiFitToPageOutline, mdiForumOutline, mdiMagnifyMinusOutline, mdiMagnifyPlusOutline, mdiOpenInNew } from "@mdi/js";
import { useSpeedStats } from "@blackbelt-technology/pi-dashboard-speed-plugin";
import type { ResearchBlackboardSnapshot, ResearchRouterState } from "@blackbelt-technology/pi-dashboard-shared/res-workflow.js";
import type { ResearchWorkbenchRelation } from "@blackbelt-technology/pi-dashboard-shared/research-workbench.js";
import type { ConfiguredRole, ResearchExecution, ResearchExecutionOriginKind } from "./research-projection.js";
import { canvasBounds, fitGraph, fitGraphBounds, layoutStagedTopology, MIN_CANVAS_SCALE, resolveSessionParents, zoomGraphAt, type CanvasNode, type CanvasView } from "./research-agent-canvas-layout.js";
import {
  buildTopologyGraph,
  planTaskStatusMeta,
  summarizePlansForScope,
  topologyStatusLabel,
  triStateLabel,
  type PlanTaskProgressSummary,
  type PositionedTopologyNode,
  type TopologyCommunicationEdge,
  type TopologyItem,
  type TopologyStep,
} from "./research-plan-topology.js";
import { ResearchMainPlanProgress } from "./ResearchPlanProgressBar.js";
import { cleanCommunicationSummary, ResearchCommunicationFeed, routerChannelLabel, routerRouteLabel, shortResearchModel } from "./ResearchCommunicationFeed.js";
import { DispatchBird, MAX_DISPATCH_TARGETS, ResearchDispatchSky, researchDispatchPath, researchWirePath, useResearchDispatchWave } from "./research-canvas-dispatch.js";
import { buildPlanLabelLookups, cleanTaskHeadline, modelTierLabel, readableLabel, resolveAgentLabel } from "./research-agent-labels.js";
import type { CollaborationCommunicationItem, CollaborationPlan } from "./use-research-collaboration.js";

export interface CanvasRoleGroup {
  roleName: string;
  roleObj: ConfiguredRole;
  executions: ResearchExecution[];
  latest: ResearchExecution;
}
export interface CanvasSessionCluster {
  sessionExec: ResearchExecution;
  title: string;
  sessionTitle?: string | null;
  roleObj: ConfiguredRole;
  isCaptain: boolean;
  childSubs: ResearchExecution[];
  childRoleGroups: CanvasRoleGroup[];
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
interface Props {
  clusters: CanvasSessionCluster[];
  plans?: CollaborationPlan[];
  communications?: CollaborationCommunicationItem[];
  routerState?: ResearchRouterState | null;
  blackboard?: ResearchBlackboardSnapshot | null;
  onOpenEvidence?: (path: string) => void;
  sessionTitles?: Record<string, string>;
  sessionRoles?: Record<string, string>;
  sessionTaskLabels?: Record<string, string>;
  sessionTaskIds?: Record<string, string>;
  cwd?: string;
  mainSessionId?: string | null;
  showPlanGate?: boolean;
  highlightedPlanId?: string | null;
  stale: boolean;
  /** Only relations whose actual endpoint executions exist are passed in. */
  relations?: ResearchWorkbenchRelation[];
  onAgent: (role: ConfiguredRole, execution?: ResearchExecution) => void;
  statusLabel: (status: string) => string;
  roleLabel: (role: string) => string;
  visible?: boolean;
  overviewTitle?: string;
  tenureTitle?: string;
  tenureBadge?: string;
  layout?: "forest" | "tree";
  onRemoveSession?: (sessionId: string, title: string) => void;
  removalPending?: boolean;
  onJumpPlanTask?: (planId: string, taskId: string, queueRevision?: number) => void;
  onOpenQueue?: (planId?: string) => void;
  onCollapse?: () => void;
}

const originGlyph = (origin?: ResearchExecutionOriginKind) =>
  origin === "lead-agent-created" ? "Agent 派生" : origin === "workflow-created" ? "工作流创建"
    : origin === "user-created" ? "用户创建" : null;

const nodeStyle = (node: CanvasNode) => ({ position: "absolute" as const, left: node.x, top: node.y, width: node.width, height: node.height });
const smoothStepPath = (fromX: number, fromY: number, toX: number, toY: number, radius = 10) => {
  const dx = toX - fromX;
  const dy = toY - fromY;
  if (Math.abs(dy) < 2) return `M ${fromX} ${fromY} L ${toX} ${toY}`;
  const midX = fromX + dx * 0.5;
  const r = Math.min(radius, Math.abs(dy) / 2, Math.abs(dx) / 4);
  if (r < 1) return `M ${fromX} ${fromY} H ${midX} V ${toY} H ${toX}`;
  const dirY = dy > 0 ? 1 : -1;
  const dirX = dx >= 0 ? 1 : -1;
  return [
    `M ${fromX} ${fromY}`,
    `L ${midX - r * dirX} ${fromY}`,
    `Q ${midX} ${fromY} ${midX} ${fromY + r * dirY}`,
    `L ${midX} ${toY - r * dirY}`,
    `Q ${midX} ${toY} ${midX + r * dirX} ${toY}`,
    `L ${toX} ${toY}`,
  ].join(" ");
};
const verticalBranch = (parent: CanvasNode, child: CanvasNode) =>
  `M ${parent.x} ${parent.y + parent.height / 2} H 12 V ${child.y + child.height / 2} H ${child.x}`;
const isLive = (status: string) => ["streaming", "started", "running"].includes(status);
const ENDED_STATUSES = new Set(["done", "failed", "cancelled"]);

function canvasStatusLabel(
  status: string,
  liveNode: boolean,
  staleObservation: boolean,
  fallback: (value: string) => string,
): string {
  if (staleObservation) return "观测已过期";
  if (liveNode) return "正在工作";
  switch (status) {
    case "ended": return "已结束";
    case "queued":
    case "pending": return "排队中";
    case "running":
    case "streaming":
    case "started": return "正在工作";
    case "idle": return "待命";
    case "completed":
    case "complete": return "已完成";
    case "failed": return "失败";
    case "blocked": return "受阻";
    case "paused": return "已暂停";
    case "stopped": return "已停止";
    case "cancelled": return "已取消";
    case "stopping": return "正在停止";
    case "waiting": return "等待返回";
    case "active": return "活跃";
    case "registered": return "已登记";
    case "unknown": return "未观测";
    default: return fallback(status);
  }
}

function formatCompactTokens(tokens?: number): string {
  if (!tokens || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(tokens);
}

function SessionFleetStats({ sessionId, status, visible }: { sessionId?: string; status: string; visible: boolean }) {
  const { stats } = useSpeedStats(sessionId, status, visible && Boolean(sessionId));
  const billing = stats?.billing;
  if (!billing) return null;
  const calls = billing.modelBreakdown.reduce((sum, entry) => sum + entry.callCount, 0);
  return (
    <span data-testid="canvas-session-stats" className="research-fleet-stats-inline text-[var(--text-tertiary)]">
      <span className="whitespace-nowrap">{calls}次</span>
      <span aria-hidden="true">·</span>
      <span className="whitespace-nowrap">{formatCompactTokens(billing.totalTokens)}</span>
      <span aria-hidden="true">·</span>
      <span className="whitespace-nowrap font-semibold text-[var(--text-secondary)]">
        {!billing.complete ? "≥" : ""}¥{billing.sessionTotalCost.toFixed(2)}
      </span>
    </span>
  );
}

function SubagentRoleFleetStats({ parentSessionId, parentStatus, roleName, fallbackCount, visible }: {
  parentSessionId?: string; parentStatus: string; roleName: string; fallbackCount: number; visible: boolean;
}) {
  const { stats } = useSpeedStats(parentSessionId, parentStatus, visible && Boolean(parentSessionId));
  const records = stats?.billingSubagentHistory?.filter(record => record.subagentRole === roleName) ?? [];
  if (!stats?.billing || records.length === 0) {
    return (
      <span className="research-fleet-stats text-[var(--text-tertiary)]">
        <span className="text-left whitespace-nowrap">{fallbackCount} runs</span>
        <span className="text-center whitespace-nowrap">· — tok</span>
        <span className="text-right whitespace-nowrap">¥—</span>
      </span>
    );
  }
  const tokens = records.reduce((sum, record) => sum + record.totalTokens, 0);
  const cost = records.reduce((sum, record) => sum + (record.cost?.total ?? 0), 0);
  return (
    <span className="research-fleet-stats text-[var(--text-secondary)]">
      <span className="text-left whitespace-nowrap">{records.length} calls</span>
      <span className="text-center whitespace-nowrap">· {formatCompactTokens(tokens)} tok</span>
      <span className="text-right whitespace-nowrap font-semibold text-[var(--text-primary)]">¥{cost.toFixed(2)}</span>
    </span>
  );
}

/** A read-only Fleet-style map of Multi-Agent sessions and their Subagent executions. */
const TREE_WAIT_TEXT: Record<string, string> = {
  capacity: "并发槽位排队",
  dependencies: "依赖前置任务",
  "research-session-concurrency-limit": "并发槽位排队",
  "research-session-capacity-limit": "会话槽位排队",
  "research-collaboration-multi-capacity": "Multi-Agent 槽位排队",
};

const EMPTY_COMMUNICATIONS: CollaborationCommunicationItem[] = [];
const EMPTY_RELATIONS: ResearchWorkbenchRelation[] = [];
const OVERVIEW_SCALE = 0.62;
const MACRO_SCALE = 0.36;

function ResearchStepFlow({ steps, selected, onSelect }: {
  steps: TopologyStep[];
  selected: number | null;
  onSelect: (index: number) => void;
}) {
  if (!steps.length) return null;
  return <nav className="research-step-flow" aria-label="步骤总览">
    {steps.map(step => {
      const roles = new Map<string, string[]>();
      for (const { role, rawRole } of step.agents) {
        if (role === step.label) continue;
        const ids = roles.get(role) ?? [];
        ids.push(rawRole);
        roles.set(role, ids);
      }
      const roleChips = [...roles].sort((a, b) => b[1].length - a[1].length).map(([role, ids]) => {
        const label = ids.length > 1 ? `${role} ×${ids.length}` : role;
        const rawIds = [...new Set(ids)].filter(id => id !== role);
        return { label, title: [label, ...rawIds].join(" · ") };
      });
      const counters = [
        { status: "active", icon: "●", count: step.activeCount },
        { status: "queued", icon: "◷", count: step.queuedCount },
        { status: "done", icon: "✓", count: step.doneCount },
        { status: "failed", icon: "!", count: step.failedCount },
      ] as const;
      const counts = counters.filter(counter => counter.count > 0);
      const description = [...counts.map(({ status, count }) => `${topologyStatusLabel[status]} ${count}`), ...roleChips.map(chip => chip.label)].join(" · ");
      return <button type="button" key={step.index} aria-label={step.label} aria-description={description || undefined}
        aria-pressed={selected === step.index} onClick={() => onSelect(step.index)} className="research-step">
        <strong>{step.label}</strong>
        {counts.length > 0 && <span className="research-step-counts">
          {counts.map(({ status, icon, count }) => <span key={status} data-status={status} title={`${topologyStatusLabel[status]} ${count}`}>{icon}{count}</span>)}
        </span>}
        {roleChips.length > 0 && <span className="research-step-agents">
          {roleChips.slice(0, 3).map(chip => <span key={chip.label} className="research-step-agent" title={chip.title}>{chip.label}</span>)}
          {roleChips.length > 3 && <span className="research-step-overflow" title={roleChips.slice(3).map(chip => chip.title).join(" · ")}>+{roleChips.length - 3}</span>}
        </span>}
      </button>;
    })}
  </nav>;
}

function ResearchCommunicationArc({ edge, from, to, selected, onSelect }: {
  edge: TopologyCommunicationEdge; from: PositionedTopologyNode; to: PositionedTopologyNode; selected: boolean; onSelect: () => void;
}) {
  const useRight = Math.abs(from.x - to.x) < Math.min(from.width, to.width) / 2;
  const [left, right] = from.x <= to.x ? [from, to] : [to, from];
  const x1 = left.x + left.width, x2 = useRight ? right.x + right.width : right.x;
  const overCards = !useRight && x2 - x1 < 88 && Math.abs(left.y - right.y) < 12;
  const y1 = left.y + (overCards ? 12 : left.height / 2);
  const y2 = right.y + (overCards ? 12 : right.height / 2);
  const bend = useRight ? 58 : Math.max(18, (x2 - x1) * 0.4);
  const lift = useRight ? 0 : overCards ? 32 : Math.min(78, 38 + Math.abs(x2 - x1) * 0.08);
  const c1 = x1 + bend, c2 = x2 + (useRight ? bend : -bend);
  const x = (x1 + x2 + 3 * (c1 + c2)) / 8;
  const y = (y1 + y2) / 2 - lift * 0.75;
  const path = `M ${x1} ${y1} C ${c1} ${y1 - lift}, ${c2} ${y2 - lift}, ${x2} ${y2}`;
  const width = edge.crossPlan ? 69 : 49;
  return <g role="button" tabIndex={0} aria-pressed={selected}
    aria-label={`${edge.crossPlan ? "跨计划" : "同伴通信"} ${edge.count} 条 · ${from.item.agent.label} ↔ ${to.item.agent.label}`}
    className="research-comm-arc" data-cross-plan={edge.crossPlan} onClick={onSelect}
    onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onSelect(); } }}>
    <title>{cleanCommunicationSummary(readableLabel(edge.latestSummary))}</title>
    <path d={path} className="research-comm-arc-line" />
    <path d={path} className="research-comm-arc-hit" />
    <g transform={`translate(${x} ${y})`}>
      <rect x={-width / 2} y={-12} width={width} height={24} rx={12} />
      <text textAnchor="middle" dominantBaseline="central">{edge.crossPlan ? "跨计划" : "💬"} {edge.count}</text>
    </g>
  </g>;
}

export function ResearchAgentCanvas({
  clusters: inputClusters,
  plans,
  communications = EMPTY_COMMUNICATIONS,
  routerState,
  blackboard,
  onOpenEvidence,
  sessionTitles,
  sessionRoles: suppliedSessionRoles,
  sessionTaskLabels: suppliedSessionTaskLabels,
  sessionTaskIds: suppliedSessionTaskIds,
  cwd,
  mainSessionId,
  showPlanGate = false,
  highlightedPlanId = null,
  stale,
  relations = EMPTY_RELATIONS,
  onAgent,
  statusLabel,
  roleLabel,
  visible = true,
  overviewTitle = "调度拓扑",
  tenureTitle,
  tenureBadge,
  onRemoveSession,
  removalPending,
  onJumpPlanTask,
  onOpenQueue,
  onCollapse,
}: Props) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);
  const roleButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const sessionButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const canvasId = useId().replaceAll(":", "");
  const executionGroupId = (expandKey: string) => `${canvasId}-rounds-${encodeURIComponent(expandKey)}`;
  const dragRef = useRef<{ pointerId: number; x: number; y: number; startX: number; startY: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [collapsedPlanIds, setCollapsedPlanIds] = useState<Set<string>>(() => new Set());
  const [expandedSessionIds, setExpandedSessionIds] = useState<Set<string>>(() => new Set());
  const [expandedRoleKeys, setExpandedRoleKeys] = useState<Set<string>>(() => new Set());
  const [expandedTaskIds, setExpandedTaskIds] = useState<Set<string>>(() => new Set());
  const [query, setQuery] = useState("");
  const [hideEnded, setHideEnded] = useState(false);
  const [commOpenOverride, setCommOpenOverride] = useState<boolean | null>(null);
  const [showCommEdges, setShowCommEdges] = useState(true);
  const [showMinimap, setShowMinimap] = useState(false);
  const [hubFocus, setHubFocus] = useState<{ key: number; tab: "communications" | "router" }>();
  const [activeCommEdgeId, setActiveCommEdgeId] = useState<string | null>(null);
  const [selectedStep, setSelectedStep] = useState<number | null>(null);
  const [focusTarget, setFocusTarget] = useState<{ step?: number; nodeIds: string[] } | null>(null);
  const [highlightedCommSessions, setHighlightedCommSessions] = useState<Set<string>>(() => new Set());
  const [size, setSize] = useState({ width: 800, height: 520 });
  const [view, setView] = useState<CanvasView>({ x: 0, y: 0, scale: 1 });
  const hasInitializedView = useRef(false);

  const blackboardCount = blackboard?.counts?.total ?? blackboard?.entries?.length ?? 0;
  const commOpen = commOpenOverride ?? (communications.length > 0 || blackboardCount > 0);
  const unresolvedCommRequests = useMemo(
    () => communications.filter(item => item.kind === "request" && !item.resolved && !item.peerSettled).length,
    [communications],
  );
  const mergedSessionTitles = useMemo(() => {
    const map: Record<string, string> = {};
    for (const [sid, title] of Object.entries(sessionTitles ?? {})) {
      const label = readableLabel(title);
      if (label) map[sid] = label;
    }
    for (const cluster of inputClusters) {
      const sid = cluster.sessionExec.sessionId ?? cluster.sessionExec.id;
      const title = readableLabel(cluster.sessionTitle === undefined ? cluster.title : cluster.sessionTitle);
      if (sid && title) map[sid] = title;
    }
    return map;
  }, [inputClusters, sessionTitles]);
  const labelLookups = useMemo(() => {
    const planLookups = buildPlanLabelLookups(plans ?? []);
    const sessionTaskLabels = { ...suppliedSessionTaskLabels, ...planLookups.sessionTaskLabels };
    const sessionTaskIds = { ...suppliedSessionTaskIds, ...planLookups.sessionTaskIds };
    const sessionRoles = { ...suppliedSessionRoles, ...planLookups.sessionRoles };
    for (const cluster of inputClusters) {
      const sid = cluster.sessionExec.sessionId ?? cluster.sessionExec.id;
      const role = readableLabel(cluster.assignedRole ?? cluster.sessionExec.role);
      const task = cleanTaskHeadline({ task: cluster.workflowDuty ?? cluster.sessionExec.prompt ?? "" });
      const taskId = readableLabel(cluster.planTaskId);
      if (role && !sessionRoles[sid]) sessionRoles[sid] = role;
      if (task && !sessionTaskLabels[sid]) sessionTaskLabels[sid] = task;
      if (taskId && !sessionTaskIds[sid]) sessionTaskIds[sid] = taskId;
    }
    return {
      ...planLookups,
      mainSessionId: mainSessionId ?? inputClusters.find(cluster => cluster.isCaptain)?.sessionExec.sessionId,
      sessionTitles: mergedSessionTitles,
      sessionTaskLabels,
      sessionTaskIds,
      sessionRoles,
    };
  }, [inputClusters, plans, mainSessionId, mergedSessionTitles, suppliedSessionTaskLabels, suppliedSessionTaskIds, suppliedSessionRoles]);
  const clusters = useMemo(() => inputClusters.map(cluster => ({
    ...cluster,
    sessionTitle: mergedSessionTitles[cluster.sessionExec.sessionId ?? cluster.sessionExec.id] || null,
    title: resolveAgentLabel(labelLookups, {
      sessionId: cluster.sessionExec.sessionId ?? cluster.sessionExec.id,
      planId: cluster.planId,
      taskId: cluster.planTaskId,
      role: cluster.assignedRole ?? cluster.sessionExec.role,
    }),
  })), [inputClusters, labelLookups]);

  const filteredClusters = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    return term
      ? clusters.filter(cluster =>
          [
            cluster.title,
            cluster.sessionExec.id,
            cluster.sessionExec.prompt,
            cluster.sessionExec.summary,
            cluster.assignedRole,
            cluster.planId,
            cluster.planTaskId,
          ].some(value => value?.toLocaleLowerCase().includes(term)),
        )
      : clusters;
  }, [clusters, query]);

  const filteredPlans = useMemo(() => {
    const raw = plans ?? [];
    const term = query.trim().toLocaleLowerCase();
    if (!term) return raw;
    const matchedClusterSessionIds = new Set(filteredClusters.map(c => c.sessionExec.sessionId).filter(Boolean));
    return raw.filter(
      plan =>
        plan.id.toLocaleLowerCase().includes(term) ||
        plan.clientPlanId?.toLocaleLowerCase().includes(term) ||
        plan.tasks.some(
          t =>
            t.id.toLocaleLowerCase().includes(term) ||
            t.role.toLocaleLowerCase().includes(term) ||
            (t.sessionId && matchedClusterSessionIds.has(t.sessionId)),
        ),
    );
  }, [plans, filteredClusters, query]);

  const orderedClusters = useMemo(
    () => [...filteredClusters].sort((a, b) => Number(b.isCaptain) - Number(a.isCaptain)),
    [filteredClusters],
  );

  const sessionParents = useMemo(() => {
    const conflicts = new Set(clusters.filter(cluster => cluster.creatorLabel === "父关系冲突").map(cluster => cluster.sessionExec.id));
    return resolveSessionParents(
      clusters.map(cluster => cluster.sessionExec.id),
      [
        ...relations,
        ...clusters.flatMap(cluster =>
          cluster.sessionExec.parentExecutionId
            ? [{ fromExecutionId: cluster.sessionExec.parentExecutionId, toExecutionId: cluster.sessionExec.id, kind: "dispatch" }]
            : [],
        ),
      ].filter(relation => !conflicts.has(relation.toExecutionId)),
    );
  }, [clusters, relations]);

  const delegatedCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const parentId of sessionParents.values()) counts.set(parentId, (counts.get(parentId) ?? 0) + 1);
    return counts;
  }, [sessionParents]);
  const clusterById = useMemo(() => new Map(clusters.map(cluster => [cluster.sessionExec.id, cluster])), [clusters]);
  const captainPlanSummary = useMemo(
    () =>
      plans !== undefined && (plans.length > 0 || showPlanGate)
        ? summarizePlansForScope(filteredPlans, {
            mainSessionId: mainSessionId ?? clusters.find(c => c.isCaptain)?.sessionExec.sessionId ?? null,
          })
        : null,
    [plans, filteredPlans, showPlanGate, mainSessionId, clusters],
  );

  const projectFolder = cwd?.split(/[\\/]/).filter(Boolean).at(-1);
  const { items, dependencyEdges, routerInfo, commEdges, steps } = useMemo(
    () =>
      buildTopologyGraph({
        clusters: orderedClusters,
        relations,
        plans: filteredPlans,
        routerState,
        communications,
        mainSessionId,
        stale,
        showPlanGate: showPlanGate && !query.trim(),
        projectFolder,
        roleLabel,
        collapsedPlanIds,
        expandedSessionIds,
        expandedRoleKeys,
      }),
    [orderedClusters, relations, filteredPlans, routerState, communications, mainSessionId, stale, showPlanGate, query, projectFolder, roleLabel, collapsedPlanIds, expandedSessionIds, expandedRoleKeys],
  );

  const endedNodeIds = useMemo(() => new Set(items.filter(item => item.stepIndex !== null && item.stepIndex !== 0
    && ENDED_STATUSES.has(item.agent.status)).map(item => item.id)), [items]);
  const scene = useMemo(() => layoutStagedTopology(
    hideEnded ? items.filter(item => !endedNodeIds.has(item.id)) : items,
    dependencyEdges,
  ), [items, dependencyEdges, hideEnded, endedNodeIds]);
  const fitView = useMemo(() => fitGraph(scene, size), [scene, size]);
  const minZoom = Math.min(fitView.scale, MIN_CANVAS_SCALE);
  const sceneById = useMemo(() => new Map(scene.nodes.map(node => [node.id, node])), [scene.nodes]);
  const laneCounts = useMemo(() => {
    const counts = new Map<number, number>();
    for (const { item } of scene.nodes) {
      if (item.stepIndex !== null) counts.set(item.stepIndex, (counts.get(item.stepIndex) ?? 0) + 1);
    }
    return counts;
  }, [scene.nodes]);
  const itemsById = useMemo(() => new Map(items.map(item => [item.id, item])), [items]);
  const hubNode = sceneById.get("router-hub");
  const mainNode = hubNode?.parentId ? sceneById.get(hubNode.parentId) : undefined;
  const passiveDispatchTargets = useMemo(() => (routerInfo?.targets ?? [])
    .filter(target => (target.status === "active" || target.status === "queued") && sceneById.has(target.id))
    .slice(0, MAX_DISPATCH_TARGETS), [routerInfo, sceneById]);
  const { wave, replay } = useResearchDispatchWave(routerInfo, visible);
  const routerChannel = wave?.decision?.providerChannel ?? routerInfo?.providerChannel;
  const routerSelected = commOpen && hubFocus?.tab === "router";
  const routerChipLabel = routerChannel ? routerChannelLabel(routerChannel) : "待命";
  const activeNodeIds = steps.flatMap(step => step.agents.filter(agent => agent.status === "active").map(agent => agent.id));
  const lod = view.scale < MACRO_SCALE ? "macro" : view.scale < OVERVIEW_SCALE ? "overview" : "detail";
  const focusedEdge = commEdges.find(edge => edge.id === activeCommEdgeId);
  const commCountById = useMemo(() => {
    const counts = new Map<string, number>();
    for (const edge of commEdges) {
      for (const id of [edge.fromNodeId, edge.toNodeId]) counts.set(id, (counts.get(id) ?? 0) + edge.count);
    }
    return counts;
  }, [commEdges]);

  const openHubTab = (tab: "communications" | "router") => {
    setCommOpenOverride(true);
    setHubFocus(previous => ({ key: (previous?.key ?? 0) + 1, tab }));
  };

  const openCommunicationEdge = (edge: TopologyCommunicationEdge) => {
    setActiveCommEdgeId(edge.id);
    openHubTab("communications");
  };

  const revealItems = (ids: readonly string[]) => {
    const planIds = new Set(collapsedPlanIds);
    const sessionIds = new Set(expandedSessionIds);
    const seen = new Set<string>();
    for (const id of ids) {
      let item = itemsById.get(id);
      while (item && !seen.has(item.id)) {
        seen.add(item.id);
        if (item.kind === "subagent-role") sessionIds.add(item.sessionId);
        if (item.kind === "plan" && item.id !== id) planIds.delete(item.rawPlan.id);
        item = item.parentId ? itemsById.get(item.parentId) : undefined;
      }
    }
    if (planIds.size !== collapsedPlanIds.size) setCollapsedPlanIds(planIds);
    if (sessionIds.size !== expandedSessionIds.size) setExpandedSessionIds(sessionIds);
  };

  const focusStep = (index: number) => {
    const ids = steps.find(step => step.index === index)?.agents.map(agent => agent.id) ?? [];
    revealItems(ids);
    setSelectedStep(index);
    setFocusTarget({ step: index, nodeIds: ids });
  };

  const focusActive = () => {
    revealItems(activeNodeIds);
    setSelectedStep(null);
    setFocusTarget({ nodeIds: activeNodeIds });
  };

  const replayDispatch = (decisionId?: string) => {
    const targets = replay(decisionId);
    revealItems(targets);
    if (targets.some(id => endedNodeIds.has(id))) setHideEnded(false);
    setSelectedStep(null);
    setFocusTarget({ nodeIds: [mainNode?.id ?? "", "router-hub", ...targets] });
  };

  useLayoutEffect(() => {
    if (wave?.outboundIds.length) revealItems(wave.outboundIds);
  }, [wave]);

  useLayoutEffect(() => {
    if (!focusTarget) return;
    const bounds = focusTarget.step === undefined
      ? canvasBounds(focusTarget.nodeIds.flatMap(id => sceneById.get(id) ?? []))
      : scene.stepBounds.get(focusTarget.step);
    if (bounds) setView(fitGraphBounds(bounds, {
      width: viewportRef.current?.clientWidth || size.width,
      height: viewportRef.current?.clientHeight || size.height,
    }));
    setFocusTarget(null);
  }, [focusTarget, scene.stepBounds, sceneById, size]);

  const togglePlan = (planId: string) => {
    setCollapsedPlanIds(prev => {
      const next = new Set(prev);
      if (next.has(planId)) next.delete(planId);
      else next.add(planId);
      return next;
    });
  };
  const toggleSession = (sessionExecId: string) => {
    setExpandedSessionIds(prev => {
      const next = new Set(prev);
      if (next.has(sessionExecId)) next.delete(sessionExecId);
      else next.add(sessionExecId);
      return next;
    });
  };
  const toggleRoleRuns = (expandKey: string) => {
    setExpandedRoleKeys(prev => {
      const next = new Set(prev);
      if (next.has(expandKey)) next.delete(expandKey);
      else next.add(expandKey);
      return next;
    });
  };
  const toggleTask = (taskKey: string) => {
    setExpandedTaskIds(prev => {
      const next = new Set(prev);
      if (next.has(taskKey)) next.delete(taskKey);
      else next.add(taskKey);
      return next;
    });
  };

  const collapseAllInline = () => {
    const firstRole = [...expandedRoleKeys][0];
    const firstSession = [...expandedSessionIds][0];
    if (firstRole) roleButtonRefs.current.get(firstRole)?.focus({ preventScroll: true });
    else if (firstSession) sessionButtonRefs.current.get(firstSession)?.focus({ preventScroll: true });
    setExpandedRoleKeys(new Set());
    setExpandedSessionIds(new Set());
    setExpandedTaskIds(new Set());
    setCollapsedPlanIds(new Set(filteredPlans.map(plan => plan.id)));
  };

  const revealNode = (node: CanvasNode) =>
    setView(previous => {
      const left = previous.x + node.x * previous.scale;
      const top = previous.y + node.y * previous.scale;
      const right = left + node.width * previous.scale;
      const bottom = top + node.height * previous.scale;
      const dx = left < 16 ? 16 - left : right > size.width - 16 ? size.width - 16 - right : 0;
      const dy = top < 16 ? 16 - top : bottom > size.height - 16 ? size.height - 16 - bottom : 0;
      return dx || dy ? { ...previous, x: previous.x + dx, y: previous.y + dy } : previous;
    });

  const openRouter = () => {
    setActiveCommEdgeId(null);
    setSelectedStep(null);
    setFocusTarget({ nodeIds: ["router-hub"] });
    openHubTab("router");
  };

  useEffect(() => {
    if (!highlightedPlanId) return;
    setCollapsedPlanIds(prev => {
      if (!prev.has(highlightedPlanId)) return prev;
      const next = new Set(prev);
      next.delete(highlightedPlanId);
      return next;
    });
    const planNode = sceneById.get(`plan:${highlightedPlanId}`);
    if (planNode) revealNode(planNode);
  }, [highlightedPlanId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const valid = new Set(clusters.map(c => c.sessionExec.id));
    setExpandedSessionIds(prev => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [clusters]);

  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const measure = () => {
      if (!visible || element.clientWidth === 0) return;
      const width = element.clientWidth;
      const height = element.clientHeight || 520;
      setSize(previous => (previous.width === width && previous.height === height ? previous : { width, height }));
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(element);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [visible]);

  useLayoutEffect(() => {
    if (hasInitializedView.current || scene.nodes.length === 0) return;
    hasInitializedView.current = true;
    setView({ scale: 1, x: Math.max(12, Math.round((size.width - scene.width) / 2)), y: 12 });
  }, [scene.width, scene.nodes.length, size.width]);

  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const bounds = element.getBoundingClientRect();
      const point = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
      setView(previous => zoomGraphAt(previous, point, Math.exp(-event.deltaY * 0.0015), minZoom));
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [minZoom]);

  const zoom = (factor: number) => setView(previous => {
    const center = { x: size.width / 2, y: size.height / 2 };
    const next = zoomGraphAt(previous, center, factor, minZoom);
    if (next.scale !== minZoom || next === previous || factor >= 1) return next;
    return { scale: minZoom, x: center.x - scene.width * minZoom / 2, y: center.y - scene.height * minZoom / 2 };
  });
  const fit = () => {
    setSelectedStep(null);
    setView(fitView);
  };

  const onCanvasKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      if (expandedRoleKeys.size > 0) {
        event.preventDefault();
        event.stopPropagation();
        const keys = [...expandedRoleKeys];
        const lastKey = keys[keys.length - 1]!;
        setExpandedRoleKeys(prev => {
          const next = new Set(prev);
          next.delete(lastKey);
          return next;
        });
        roleButtonRefs.current.get(lastKey)?.focus({ preventScroll: true });
        return;
      }
      if (expandedSessionIds.size > 0) {
        event.preventDefault();
        event.stopPropagation();
        const ids = [...expandedSessionIds];
        const lastId = ids[ids.length - 1]!;
        setExpandedSessionIds(prev => {
          const next = new Set(prev);
          next.delete(lastId);
          return next;
        });
        sessionButtonRefs.current.get(lastId)?.focus({ preventScroll: true });
        return;
      }
    }
    if (event.target !== event.currentTarget) return;
    const delta: Record<string, [number, number]> = { ArrowLeft: [70, 0], ArrowRight: [-70, 0], ArrowUp: [0, 70], ArrowDown: [0, -70] };
    if (delta[event.key]) {
      event.preventDefault();
      const [dx, dy] = delta[event.key];
      setView(previous => ({ ...previous, x: previous.x + dx, y: previous.y + dy }));
    } else if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      zoom(1.25);
    } else if (event.key === "-") {
      event.preventDefault();
      zoom(1 / 1.25);
    } else if (event.key === "Home") {
      event.preventDefault();
      fit();
    }
  };

  const beginDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as Element).closest("button, details, [role='button']")) return;
    dragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, startX: view.x, startY: view.y };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDragging(true);
  };
  const moveDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current || dragRef.current.pointerId !== event.pointerId) return;
    const dx = event.clientX - dragRef.current.x;
    const dy = event.clientY - dragRef.current.y;
    setView(previous => ({ ...previous, x: dragRef.current!.startX + dx, y: dragRef.current!.startY + dy }));
  };
  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) {
      dragRef.current = null;
      setDragging(false);
    }
  };

  const renderNodeMeta = (node: PositionedTopologyNode, model?: string) => {
    const { stepLabel, stageLabel, agent } = node.item;
    const count = commCountById.get(node.id);
    const tier = agent.modelTier && modelTierLabel[agent.modelTier];
    return <span className="research-node-pills">
      <span className="research-node-step" title={stageLabel}>{stepLabel}</span>
      {(tier || model) && <span className="research-node-model truncate" title={model}>
        {tier}{tier && model && " · "}{model && <span>{shortResearchModel(model)}</span>}
      </span>}
      {!!count && <span className="research-node-comm" aria-label={`${count} 条同伴通信`}>💬 {count}</span>}
    </span>;
  };

  const renderSessionCard = (node: PositionedTopologyNode, cluster: CanvasSessionCluster, planTaskSummary?: PlanTaskProgressSummary) => {
    const row = cluster.sessionExec;
    const { label: title, role, rawRole } = node.item.agent;
    const liveNode = !(stale && row.source === "observation") && isLive(row.status);
    const taskMeta = planTaskSummary ? planTaskStatusMeta(planTaskSummary.rawStatus, planTaskSummary.error) : null;
    const isTaskIncompleteEnded = taskMeta?.tone === "blocked" || taskMeta?.tone === "failed";
    const taskReason = planTaskSummary?.error || planTaskSummary?.summary || planTaskSummary?.waitingReason;
    const parentExecId = sessionParents.get(row.id);
    const parentCluster = parentExecId && clusterById.get(parentExecId);
    const directParent = row.parentExecutionId !== row.id ? row.parentExecutionId : undefined;
    const recordedParents = relations.filter(relation => relation.kind === "dispatch" && relation.toExecutionId === row.id && relation.fromExecutionId !== row.id);
    const recordedCreator = !!directParent || recordedParents.length > 0;
    const isAgentCreated = !!parentExecId || recordedCreator || cluster.origin === "lead-agent-created";
    const origin = isAgentCreated ? "lead-agent-created" : cluster.origin ?? "unknown";
    const recordedParentIds = new Set([directParent, ...recordedParents.map(relation => relation.fromExecutionId)].filter((id): id is string => !!id));
    const parentConflict = recordedParentIds.size > 1 || cluster.creatorLabel === "父关系冲突";
    const creatorId =
      cluster.creatorSessionId ??
      directParent?.replace(/^session-/, "") ??
      (recordedParents.length === 1 ? recordedParents[0].fromExecutionId.replace(/^session-/, "") : undefined);
    const creatorLabel = parentConflict
      ? "父关系冲突"
      : parentCluster
      ? parentCluster.title
      : isAgentCreated
      ? readableLabel(cluster.creatorLabel) && !["用户", "父会话", "主agent"].includes(cluster.creatorLabel!)
        ? `${readableLabel(cluster.creatorLabel)}（未载入）`
        : creatorId
        ? `${readableLabel(creatorId) || resolveAgentLabel(labelLookups, { sessionId: creatorId })}（未载入）`
        : "父会话未载入"
      : cluster.creatorLabel;
    let sessionDepth = 0;
    let ancestor = parentExecId;
    while (ancestor) {
      sessionDepth += 1;
      ancestor = sessionParents.get(ancestor);
    }
    const delegatedCount = delegatedCounts.get(row.id) ?? 0;
    const liveSubCount = cluster.childSubs.filter(sub => !(stale && sub.source === "observation") && isLive(sub.status)).length;
    const model = row.observedModel ?? row.requestedModel ?? planTaskSummary?.requestedModel;
    const objective = readableLabel(planTaskSummary?.task || cluster.workflowDuty || row.prompt);
    const progress = readableLabel(planTaskSummary?.summary || row.summary || row.recentOutput?.at(-1) || row.output);
    const description = (isTaskIncompleteEnded && readableLabel(taskReason)) || objective;
    const staleObservation = stale && row.source === "observation";
    const statusText = canvasStatusLabel(row.status, liveNode, staleObservation, statusLabel);
    const showUnlinkedCreator = parentConflict || (isAgentCreated && !parentCluster);
    const isExpanded = expandedSessionIds.has(row.id);
    const originLabel = originGlyph(origin);
    const childCount = cluster.childSubs.length;
    const dependencies = planTaskSummary?.dependsOn?.length ?? 0;

    const isCommHighlighted =
      (row.sessionId && highlightedCommSessions.has(row.sessionId)) || highlightedCommSessions.has(row.id);

    return (
      <div key={node.id} style={nodeStyle(node)} data-topology-node={node.id} className="research-canvas-position research-fleet-node-wrap flex items-center">
        <div
          data-comm-highlighted={isCommHighlighted ? "true" : undefined}
          data-status={node.item.agent.status}
          className={`research-fleet-card research-fleet-card--session h-full w-full ${
            isCommHighlighted
              ? "ring-2 ring-[var(--accent-primary)] shadow-md"
              : isExpanded
              ? "ring-1 ring-[var(--accent-primary)]/45"
              : ""
          }`}
        >
          <button
            ref={element => {
              if (element) sessionButtonRefs.current.set(row.id, element);
              else sessionButtonRefs.current.delete(row.id);
            }}
            type="button"
            data-testid="canvas-session-node"
            data-origin={origin}
            data-parent-id={parentExecId ?? cluster.planId ?? undefined}
            data-depth={sessionDepth}
            aria-expanded={isExpanded}
            aria-label={`${isExpanded ? "收起" : "展开"} ${title} 下属节点`}
            onClick={() => toggleSession(row.id)}
            onFocus={() => revealNode(node)}
            className="research-fleet-card-body focus-ring"
          >
            <span className="research-node-header">
              <span className="research-node-heading">
                <span className="min-w-0 flex-1 truncate text-[13px] font-semibold" title={title === role ? rawRole : cluster.title}>{title}</span>
                <span
                  data-testid={taskMeta ? "canvas-session-plan-task-status" : undefined}
                  data-task-status={planTaskSummary?.rawStatus}
                  data-status={node.item.agent.status}
                  title={taskReason}
                  className="research-node-status"
                >
                  {taskMeta && !(liveNode && taskMeta.tone === "in_progress") ? taskMeta.label : statusText}
                </span>
              </span>
              {renderNodeMeta(node, model)}
            </span>

            <div className="research-node-summary">
              {cluster.isCaptain && captainPlanSummary ? <ResearchMainPlanProgress summary={captainPlanSummary} compact />
                : description && <span className="research-node-objective" title={description}>{description}</span>}
              {showUnlinkedCreator && creatorLabel ? (
                <span data-testid="canvas-session-creator" title={creatorLabel}
                  className={`block truncate ${parentConflict ? "text-[var(--accent-red)]" : ""}`}>{creatorLabel}</span>
              ) : progress && progress !== description && (
                <span className="research-node-progress" title={progress}>{cleanCommunicationSummary(progress, 100)}</span>
              )}
            </div>

            {(originLabel || delegatedCount > 0 || childCount > 0 || dependencies > 0) && (
              <span className="research-fleet-footer">
                {originLabel && <span data-testid="canvas-session-origin">{originLabel}</span>}
                {childCount > 0 && <span className="inline-flex items-center gap-0.5" title={liveSubCount ? `${liveSubCount} 个运行中` : undefined}>
                  子代理 ×{childCount}
                  <Icon path={isExpanded ? mdiChevronDown : mdiChevronRight} size={0.44} />
                </span>}
                {delegatedCount > 0 && <span>Multi-Agent ×{delegatedCount}</span>}
                {dependencies > 0 && <span>依赖 {dependencies}</span>}
              </span>
            )}
          </button>

          {/* Dedicated Bottom Bar: Left=Stats, Right=Actions (zero collision!) */}
          <div className="research-fleet-actionbar">
            <div className="min-w-0 flex-1 truncate">
              <SessionFleetStats sessionId={row.sessionId} status={row.status} visible={visible} />
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                className="research-fleet-mini-btn text-[var(--accent-text)]"
                aria-label={`查看 ${title} 会话详情`}
                title="查看会话详情与纠偏"
                onClick={event => {
                  event.stopPropagation();
                  onAgent(cluster.roleObj, row);
                }}
              >
                详情
              </button>
              {onRemoveSession && row.sessionId && (
                <button
                  type="button"
                  className="research-fleet-remove"
                  disabled={removalPending}
                  aria-label={`从当前批次移除 ${title}`}
                  onClick={event => {
                    event.stopPropagation();
                    onRemoveSession(row.sessionId!, title);
                  }}
                >
                  移除
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderPlanNode = (node: PositionedTopologyNode, item: Extract<TopologyItem, { kind: "plan" }>) => {
    const { plan, rawPlan, multiAgentCount } = item;
    const isExpanded = !collapsedPlanIds.has(rawPlan.id);
    const isHighlighted = highlightedPlanId === rawPlan.id;
    const incompleteEnded = plan.blocked + plan.failed;
    const incompletePercent = plan.effectiveTotal > 0 ? Math.min(100 - plan.progressPercent, Math.round((incompleteEnded / plan.effectiveTotal) * 100)) : 0;
    const statusText =
      incompleteEnded > 0 && plan.state === "ended"
        ? `受阻/未完成 ${incompleteEnded}`
        : plan.isCancelled
        ? plan.cancelled > 0 ? `已取消 ${plan.cancelled}` : "已取消"
        : plan.completed === plan.effectiveTotal && plan.effectiveTotal > 0
        ? "全部完成"
        : plan.queued > 0 && plan.inProgress === 0
        ? `排队 ${plan.queued}`
        : triStateLabel(plan.state);
    return (
      <div key={node.id} style={nodeStyle(node)} data-topology-node={node.id} className="research-canvas-position flex items-center">
        <div
          data-status={item.agent.status}
          className={`research-fleet-card h-full w-full ${isHighlighted ? "ring-2 ring-[var(--accent-primary)]" : ""}`}
        >
          <button
            type="button"
            data-testid="canvas-plan-node"
            aria-expanded={isExpanded}
            aria-label={`${isExpanded ? "收起" : "展开"} Plan ${plan.label}`}
            onClick={() => togglePlan(rawPlan.id)}
            onFocus={() => revealNode(node)}
            className="research-fleet-card-body focus-ring"
          >
            <span className="research-node-header">
              <span className="research-node-heading">
                <span className="min-w-0 flex-1 truncate text-[13px] font-semibold" title={plan.label}>Plan · {plan.label}</span>
                <Icon path={isExpanded ? mdiChevronDown : mdiChevronRight} size={0.5} className="shrink-0 text-[var(--text-secondary)]" />
              </span>
              <span className="research-node-pills">
                <span className="research-node-step" title={item.stageLabel}>{item.stepLabel}</span>
                <span className="text-[var(--text-secondary)]">1:{multiAgentCount} Multi-Agent</span>
              </span>
            </span>

            <div className="shrink-0 space-y-1">
              <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-tertiary)]">
                <div className="h-full bg-[var(--accent-green)] transition-all duration-300" style={{ width: `${plan.progressPercent}%` }} />
                {incompletePercent > 0 && (
                  <div className="h-full bg-[var(--accent-red)] transition-all duration-300" style={{ width: `${incompletePercent}%` }} />
                )}
              </div>
              <div className="flex items-center justify-between gap-1.5 text-[10px]">
                <span className="research-node-status truncate" data-status={item.agent.status}>
                  {statusText}
                  {plan.cancelled > 0 && !plan.isCancelled ? ` · 已取消 ${plan.cancelled}` : ""}
                  {plan.inProgress > 0 && plan.queued > 0 ? ` · 排队 ${plan.queued}` : ""}
                </span>
                <span className="font-mono text-[var(--text-secondary)]">
                  {plan.completed}/{plan.effectiveTotal} ({plan.progressPercent}%)
                </span>
              </div>
            </div>
          </button>
        </div>
      </div>
    );
  };

  const renderPlanTaskNode = (node: PositionedTopologyNode, item: Extract<TopologyItem, { kind: "plan-task" }>) => {
    const { planId, task, rawTask } = item;
    const taskKey = `${planId}:${task.id}`;
    const isExpanded = expandedTaskIds.has(taskKey);
    const parentPlan = filteredPlans.find(plan => plan.id === planId);
    const taskHeadline = resolveAgentLabel(labelLookups, { sessionId: task.sessionId, planId, taskId: task.id, role: task.role });
    const objective = readableLabel(task.task) || taskHeadline;
    const taskMeta = planTaskStatusMeta(task.rawStatus, task.error);
    const isIncompleteEnded = taskMeta.tone === "blocked" || taskMeta.tone === "failed";
    const progress = readableLabel(task.error || task.summary) || TREE_WAIT_TEXT[task.waitingReason ?? ""];
    const statusChip = taskMeta.label;

    return (
      <div key={node.id} style={nodeStyle(node)} data-topology-node={node.id} className={`research-canvas-position research-plan-task-wrap flex items-center ${isExpanded ? "task-expanded" : ""}`}>
        <div
          data-status={item.agent.status}
          className="research-fleet-card relative h-full w-full"
        >
          <button
            type="button"
            data-testid="canvas-queued-task-node"
            data-work-state={task.state}
            data-task-status={task.rawStatus}
            aria-expanded={isExpanded}
            aria-label={`Plan 任务 ${taskHeadline}（${statusChip}）`}
            title={taskHeadline}
            onClick={() => toggleTask(taskKey)}
            onFocus={() => revealNode(node)}
            className="research-fleet-card-body focus-ring"
          >
            <span className="research-node-header">
              <span className="research-node-heading">
                <span className="min-w-0 flex-1 truncate text-[13px] font-semibold" title={item.agent.rawRole}>{item.agent.role}</span>
                <span className="research-node-status" data-status={item.agent.status} title={readableLabel(task.error) || undefined}>{statusChip}</span>
              </span>
              {renderNodeMeta(node, rawTask.requestedModel)}
            </span>
            <span className="research-node-summary">
              <span className="research-node-objective" title={objective}>{objective}</span>
              {progress && progress !== objective && <span className="research-node-progress" title={progress}>{cleanCommunicationSummary(progress, 100)}</span>}
            </span>
          </button>

          {task.state === "queued" && (onJumpPlanTask || onOpenQueue) && (
            <div className="research-fleet-actionbar">
              <span className="truncate text-[9px] text-[var(--text-tertiary)]">Multi-Agent</span>
              <div className="flex shrink-0 items-center gap-1">
                {onOpenQueue && (
                  <button
                    type="button"
                    className="research-fleet-mini-btn text-[var(--text-secondary)]"
                    aria-label={`打开 ${item.agent.role} 排队管理`}
                    onClick={event => {
                      event.stopPropagation();
                      onOpenQueue(planId);
                    }}
                  >
                    调序
                  </button>
                )}
                {onJumpPlanTask && (
                  <button
                    type="button"
                    className="research-fleet-mini-btn text-[var(--accent-text)]"
                    onClick={event => {
                      event.stopPropagation();
                      onJumpPlanTask(planId, task.id, parentPlan?.revision);
                    }}
                  >
                    优先启动
                  </button>
                )}
              </div>
            </div>
          )}

          {isExpanded && (
            <div className="absolute left-0 top-[calc(100%+4px)] z-popover w-56 rounded-lg border border-[var(--border-primary)] bg-[var(--bg-secondary)] p-2 text-[10.5px] text-[var(--text-secondary)] shadow-md">
              <p className="font-medium text-[var(--text-primary)]" title={item.agent.rawRole}>
                {item.agent.role}{readableLabel(task.id) ? ` · ${readableLabel(task.id)}` : ""}
              </p>
              {isIncompleteEnded && (
                <p className="mt-1 font-medium text-[var(--accent-red)]">
                  状态：{taskMeta.label}{task.error ? `（${task.error}）` : ""}
                </p>
              )}
              <p className="mt-1 whitespace-pre-wrap break-words">{readableLabel(task.task) || taskHeadline}</p>
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderSubagentRoleNode = (node: PositionedTopologyNode, item: Extract<TopologyItem, { kind: "subagent-role" }>) => {
    const { sessionId, group, expandKey } = item;
    const parentCluster = clusterById.get(sessionId);
    const current = group.latest;
    const summary = (current.prompt ?? current.summary ?? "").replace(/^Task:\s*/i, "").replace(/\s+/g, " ").trim();
    const hasMultiple = group.executions.length > 1;
    const isExpanded = expandedRoleKeys.has(expandKey);
    const roleLive = group.executions.some(ex => !(stale && ex.source === "observation") && isLive(ex.status));
    const progress = readableLabel(current.summary ?? current.output);

    return (
      <div key={node.id} style={nodeStyle(node)} data-topology-node={node.id} className="research-canvas-position relative group">
        {hasMultiple && !isExpanded && (
          <>
            {group.executions.length > 2 && (
              <div
                className="pointer-events-none absolute inset-0 translate-x-2 translate-y-2 rounded-[10px] border border-dashed border-[var(--accent-purple)]/40 bg-[var(--bg-secondary)]"
                style={{ zIndex: 0, opacity: 0.55 }}
              />
            )}
            <div
              className="pointer-events-none absolute inset-0 translate-x-1 translate-y-1 rounded-[10px] border border-dashed border-[var(--accent-purple)]/60 bg-[var(--bg-secondary)]"
              style={{ zIndex: 1, opacity: 0.8 }}
            />
          </>
        )}

        <button
          type="button"
          data-testid="canvas-role-node"
          ref={element => {
            if (element) roleButtonRefs.current.set(expandKey, element);
            else roleButtonRefs.current.delete(expandKey);
          }}
          aria-label={
            hasMultiple
              ? `${isExpanded ? "收起" : "展开"} ${item.agent.role} 的 ${group.executions.length} 次 Subagent 执行`
              : `查看 ${item.agent.role} 详情`
          }
          aria-expanded={hasMultiple ? isExpanded : undefined}
          aria-controls={hasMultiple ? executionGroupId(expandKey) : undefined}
          onFocus={() => revealNode(node)}
          onClick={() => {
            if (hasMultiple) toggleRoleRuns(expandKey);
            else onAgent(group.roleObj, current);
          }}
          data-status={item.agent.status}
          className="research-fleet-card research-fleet-card--subagent relative z-10 h-full w-full focus-ring cursor-pointer"
        >
          <span className="research-node-header">
            <span className="research-node-heading">
              <span className="min-w-0 flex-1 truncate text-[13px] font-semibold" title={item.agent.rawRole}>{item.agent.role}</span>
              <span className="research-node-status" data-status={item.agent.status}>
                {canvasStatusLabel(current.status, roleLive, stale && current.source === "observation", statusLabel)}
              </span>
            </span>
            {renderNodeMeta(node, current.observedModel ?? current.requestedModel)}
          </span>

          <span className="research-node-summary">
            {summary && <span className="research-node-objective" title={summary}>{summary}</span>}
            {progress && progress !== summary && <span className="research-node-progress" title={progress}>{cleanCommunicationSummary(progress, 100)}</span>}
          </span>
          <div className="flex shrink-0 items-center justify-between gap-1 text-[10px] text-[var(--text-secondary)]">
            <SubagentRoleFleetStats
              parentSessionId={parentCluster?.sessionExec.sessionId}
              parentStatus={parentCluster?.sessionExec.status ?? "idle"}
              roleName={group.roleName}
              fallbackCount={group.executions.length}
              visible={visible}
            />
            {hasMultiple && (
              <span className="shrink-0 font-medium">{isExpanded ? "收起 ▴" : "展开 ▾"}</span>
            )}
          </div>
        </button>
      </div>
    );
  };

  const renderSubagentRunNode = (node: PositionedTopologyNode, item: Extract<TopologyItem, { kind: "subagent-run" }>) => {
    const { group, execution, roundIndex } = item;
    const live = !(stale && execution.source === "observation") && isLive(execution.status);
    const task = (execution.prompt ?? execution.summary ?? execution.output ?? "").replace(/^Task:\s*/i, "").replace(/\s+/g, " ").trim();

    return (
      <button
        key={node.id}
        type="button"
        data-testid="canvas-execution-node"
        data-topology-node={node.id}
        data-expanded="true"
        data-status={item.agent.status}
        aria-label={`查看 ${item.agent.role} 第 ${roundIndex} 次详情`}
        title={item.agent.rawRole}
        style={nodeStyle(node)}
        onFocus={() => revealNode(node)}
        onClick={() => onAgent(group.roleObj, execution)}
        className="research-canvas-execution research-fleet-card research-fleet-card--subagent focus-ring"
      >
        <span className="research-node-header">
          <span className="research-node-heading">
            <span className="text-[11px] font-semibold">第 {roundIndex} 次{roundIndex === group.executions.length ? " · 最新" : ""}</span>
            <span className="research-node-status" data-status={item.agent.status}>
              {canvasStatusLabel(execution.status, live, stale && execution.source === "observation", statusLabel)}
            </span>
          </span>
          {renderNodeMeta(node, execution.observedModel ?? execution.requestedModel)}
        </span>
        <span className="research-node-summary">
          {task && <span className="research-node-objective" title={task}>{task}</span>}
        </span>
        <span className="flex shrink-0 items-center justify-between gap-2 text-[10px] text-[var(--text-secondary)]">
          <span>{execution.startedAt ? new Date(execution.startedAt).toLocaleTimeString() : ""}</span>
          <span className="font-medium">详情 →</span>
        </span>
      </button>
    );
  };

  const renderCompactNode = (node: PositionedTopologyNode) => {
    const { item } = node;
    const { agent, kind } = item;
    const headline = item.compactTitle ?? agent.label;
    const tooltip = kind === "subagent-role" || (kind === "session" && agent.label === agent.role) ? agent.rawRole : agent.label;
    const task = kind === "plan-task" ? item.task : kind === "session" ? item.planTask : undefined;
    const taskMeta = task && planTaskStatusMeta(task.rawStatus, task.error);
    let status = agent.status === "active" ? "进行中" : topologyStatusLabel[agent.status];
    if (taskMeta) {
      status = taskMeta.tone === "completed" || taskMeta.tone === "queued" ? taskMeta.label : taskMeta.shortLabel;
    } else if (kind === "session" && agent.status === "failed" && item.cluster.sessionExec.status === "blocked") {
      status = "受阻";
    }
    return <button key={node.id} type="button" style={nodeStyle(node)} data-topology-node={node.id}
      data-node-kind={kind} data-status={agent.status} className={`research-overview-node research-fleet-card ${kind === "session" ? "research-fleet-node-wrap" : ""}`}
      title={tooltip} aria-label={`聚焦 ${agent.label}`} aria-description={`${agent.role} · ${status}`}
      onFocus={() => revealNode(node)}
      onClick={() => {
        setSelectedStep(null);
        setFocusTarget({ nodeIds: [node.id] });
      }}>
      <strong title={tooltip}>{headline}</strong>
      <span className="research-overview-status">
        <span className="research-overview-dot" aria-hidden="true" />
        {lod === "overview" && <>
          {agent.role !== headline && kind !== "plan" && <span className="research-overview-role" title={agent.rawRole}>{agent.role}</span>}
          <span className="research-overview-status-word">{status}</span>
        </>}
      </span>
    </button>;
  };

  const renderRouterNode = (node: PositionedTopologyNode) => {
    if (!routerInfo) return null;
    const { fallbackChain, targets } = routerInfo;
    const latestDecision = wave?.decision ?? routerInfo.latestDecision;
    const providerChannel = routerChannel;
    const activeModel = latestDecision?.routerModelObserved
      ?? routerState?.policyModels?.find(model => model.channel === providerChannel)?.id
      ?? (wave?.decision ? null : routerInfo.activeModel);
    const fallbackUsed = latestDecision?.fallbackUsed ?? routerInfo.fallbackUsed;
    const attempts = latestDecision?.attempts ?? (wave?.decision ? [] : routerInfo.attempts);
    const latestTargets = targets.filter(target => latestDecision && target.decisionId === latestDecision.decisionId);
    const latestQueued = latestTargets.filter(target => target.status === "queued").length;
    let caption = targets.length ? `${targets.length} 项任务已纳入调度` : "正在旁观主控";
    if (latestDecision) {
      const outcome = latestQueued ? `${latestQueued} 项任务入队`
        : latestTargets.length ? `分发 ${latestTargets.length} 项任务` : routerRouteLabel(latestDecision.route);
      caption = outcome;
    }
    const latency = latestDecision ? `${latestDecision.latencyMs}ms` : null;
    const channels = ["oc", "sqface", "official"] as const;
    const activeHop = channels.findIndex(channel => channel === providerChannel);
    return <button key={node.id} id={`${canvasId}-router-hub`} type="button" style={nodeStyle(node)}
      data-topology-node={node.id} data-testid="canvas-router-hub" className={`rt-hub research-fleet-card fx-progress${lod === "detail" ? "" : " rt-hub--compact"}`}
      aria-label="旁观路由节点" aria-description={routerChipLabel} aria-pressed={routerSelected}
      onFocus={() => revealNode(node)}
      onClick={openRouter}>
      <span className="rt-hub-title">
        <svg viewBox="-22 -17 44 34" aria-hidden="true"><DispatchBird /></svg>
        <strong>旁观路由</strong>
      </span>
      {lod === "detail" ? <>
        <span className="rt-model" title={activeModel ?? undefined}>
          {activeModel ? shortResearchModel(activeModel) : providerChannel ? routerChipLabel : "等待模型观测"}
        </span>
        <span className="rt-chain" aria-label="OC · Sqface · 官方">
          {fallbackChain.map((label, index) => {
            const channel = channels[index]!;
            const failed = attempts.some(attempt => attempt.channel === channel && !attempt.ok)
              || (fallbackUsed && (activeHop > index || providerChannel === "fallback-rule") && !attempts.length);
            const status = channel === providerChannel ? "current" : failed ? "failed" : "idle";
            return <span key={channel} className="rt-hop" data-hop={status}>
              <i aria-hidden="true" />{label}
            </span>;
          })}
        </span>
        <span className="rt-caption" title={latency ? `${caption} · ${latency}` : caption}>{caption}</span>
      </> : <span className="rt-channel" title={activeModel ?? undefined}>{routerChipLabel}</span>}
    </button>;
  };

  const miniW = 136;
  const miniH = 82;
  const miniScale = Math.min((miniW - 8) / Math.max(1, scene.width), (miniH - 8) / Math.max(1, scene.height));
  const hasInlineExpansions = expandedSessionIds.size > 0 || expandedRoleKeys.size > 0 || expandedTaskIds.size > 0;
  const hasOpenPlans = filteredPlans.some(plan => !collapsedPlanIds.has(plan.id));

  return (
    <section className="research-agent-canvas rounded-xl border border-[var(--border-primary)] bg-[var(--bg-secondary)]" aria-label="Agent 协作拓扑画布">
      <header className="research-canvas-toolbar">
        <div className="research-canvas-title">
          <Icon path={mdiAccountGroup} size={0.6} className="shrink-0" />
          {tenureTitle && (
            <span className="truncate" title={tenureTitle}>{tenureTitle}</span>
          )}
          <span className={tenureTitle ? "shrink-0 font-medium text-[var(--text-secondary)]" : "truncate"}>{overviewTitle}</span>
          {tenureBadge && (
            <span
              className={`shrink-0 rounded-full border px-2 py-0 text-[10.5px] font-medium ${
                tenureBadge === "当前"
                  ? "border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] text-[var(--accent-text)]"
                  : "border-[var(--border-primary)] bg-[var(--bg-tertiary)] text-[var(--text-secondary)]"
              }`}
            >
              {tenureBadge}
            </span>
          )}
        </div>

        <div className="research-canvas-actions">
          {routerInfo && <button type="button" onClick={() => replayDispatch()} className="research-toolbar-button research-replay-button">
            <span aria-hidden="true">▷</span> 回放分发
          </button>}
          <button
            type="button"
            data-testid="research-toggle-comm-feed"
            aria-pressed={commOpen}
            onClick={() => setCommOpenOverride(!commOpen)}
            className="research-toolbar-button"
            title="协作通信与研究成果"
          >
            <Icon path={mdiForumOutline} size={0.54} />
            <span>通信与成果 ({communications.length + blackboardCount})</span>
            {unresolvedCommRequests > 0 && (
              <span
                aria-label={`${unresolvedCommRequests} 条待回复求助`}
                className="inline-block h-1.5 w-1.5 rounded-full bg-[var(--accent-orange)]"
              />
            )}
          </button>
          {routerInfo && <button type="button" className="research-toolbar-button research-router-chip"
            aria-controls={`${canvasId}-router-hub`} aria-pressed={routerSelected} onClick={openRouter}>
            <svg viewBox="-22 -17 44 34" aria-hidden="true"><DispatchBird /></svg>
            旁观路由 · {routerChipLabel}
          </button>}
        </div>

        <div className="research-canvas-scope" role="group" aria-label="画布范围">
          <button type="button" onClick={fit} className="research-toolbar-button">全览</button>
          <button type="button" onClick={focusActive} disabled={!activeNodeIds.length} className="research-toolbar-button">运行中</button>
          <button type="button" onClick={() => setHideEnded(value => !value)} aria-pressed={hideEnded}
            disabled={!endedNodeIds.size && !hideEnded} className="research-toolbar-button">隐藏已结束</button>
        </div>

        <div className="research-canvas-tools">
          <input type="search" aria-label="搜索会话" placeholder="搜索节点…" value={query}
            onChange={event => setQuery(event.target.value)} className="research-canvas-search" />
          <details className="research-canvas-view" onBlur={event => {
            if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
          }} onKeyDown={event => {
            if (event.key === "Escape" && event.currentTarget.open) {
              event.stopPropagation();
              event.currentTarget.open = false;
              event.currentTarget.querySelector("summary")?.focus();
            }
          }}>
            <summary className="research-toolbar-button"><span>视图</span><Icon path={mdiChevronDown} size={0.48} /></summary>
            <div className="research-canvas-view-options">
              <button type="button" className="research-toolbar-button" aria-pressed={showCommEdges}
                onClick={() => setShowCommEdges(value => !value)}>通信连线</button>
              <button type="button" className="research-toolbar-button" aria-pressed={showMinimap}
                onClick={() => setShowMinimap(value => !value)}>缩略图</button>
              <button type="button" className="research-toolbar-button" disabled={!hasInlineExpansions && !hasOpenPlans}
                onClick={collapseAllInline}>收起全部</button>
              {collapsedPlanIds.size > 0 && <button type="button" className="research-toolbar-button"
                onClick={() => setCollapsedPlanIds(new Set())}>展开全部 Plan</button>}
              <details className="research-canvas-legend">
                <summary className="research-toolbar-button"><span>图例</span><Icon path={mdiChevronDown} size={0.48} /></summary>
                <ul>
                  <li><i className="research-legend-observation" />主控旁观</li>
                  <li><i className="research-legend-dispatch" />旁观分发</li>
                  <li><i style={{ color: "var(--text-secondary)" }} />执行计划</li>
                  <li><i style={{ color: "var(--accent-green)" }} />运行中</li>
                  <li><i style={{ color: "var(--accent-orange)" }} />依赖 / 排队 / 交接</li>
                  <li><i style={{ color: "var(--accent-red)" }} />受阻 / 失败</li>
                </ul>
              </details>
            </div>
          </details>
          {onCollapse && <button type="button" onClick={onCollapse} className="research-toolbar-button" aria-label="收起历史批次拓扑">收起</button>}
        </div>
      </header>

      <ResearchStepFlow steps={steps} selected={selectedStep} onSelect={focusStep} />
      <div className="research-canvas-body">
      <div
        ref={viewportRef}
        data-testid="research-canvas-viewport"
        data-scale={view.scale.toFixed(3)}
        data-lod={lod}
        role="region"
        aria-label="Agent 调度拓扑画布"
        tabIndex={0}
        onKeyDown={onCanvasKey}
        onPointerDown={beginDrag}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
        className={`research-canvas-viewport outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-primary)] ${
          dragging ? "cursor-grabbing" : "cursor-grab"
        }`}
      >
        <div
          ref={worldRef}
          className="research-canvas-scene"
          style={{
            "--canvas-scale": view.scale,
            transition: dragging ? "none" : undefined,
            position: "absolute",
            left: 0,
            top: 0,
            width: scene.width,
            height: scene.height,
            transformOrigin: "0 0",
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
          } as CSSProperties}
        >
          {steps.map(step => {
            const bounds = scene.stepBounds.get(step.index);
            return bounds && <div key={step.index} className="research-step-lane" aria-hidden="true"
              style={{ left: bounds.x - 12, top: bounds.y, width: bounds.width + 24, height: `calc(${bounds.height + 12}px + var(--research-lane-header-space))` }}>
              <span className="research-step-lane-header">{step.label} · {laneCounts.get(step.index)} 项</span>
            </div>;
          })}
          <svg aria-hidden="true" width={scene.width} height={scene.height} className="rt-wires">
            <defs>
              <marker id={`${canvasId}-arrow-neutral`} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
                <path d="M 0 0.7 L 6.5 3.5 L 0 6.3 Z" fill="var(--text-secondary)" />
              </marker>
              <marker id={`${canvasId}-arrow-green`} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
                <path d="M 0 0.7 L 6.5 3.5 L 0 6.3 Z" fill="var(--accent-green)" />
              </marker>
              <marker id={`${canvasId}-arrow-orange`} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
                <path d="M 0 0.7 L 6.5 3.5 L 0 6.3 Z" fill="var(--accent-orange)" />
              </marker>
              <marker id={`${canvasId}-arrow-red`} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
                <path d="M 0 0.7 L 6.5 3.5 L 0 6.3 Z" fill="var(--accent-red)" />
              </marker>
            </defs>

            {hubNode && mainNode && <path className="rt-observation-tether" d={researchWirePath(mainNode, hubNode)} />}
            {hubNode && <g className="rt-passive-arcs">
              {passiveDispatchTargets.map(target => <path key={target.id} className="rt-passive-arc" data-target-id={target.id}
                d={researchDispatchPath(hubNode, sceneById.get(target.id)!)} />)}
            </g>}

            {scene.nodes
              .filter(node => node.item.kind !== "router" && node.parentId && sceneById.has(node.parentId))
              .map(node => {
                const parent = sceneById.get(node.parentId!)!;
                const item = node.item;
                const isSubagentEdge = item.kind === "subagent-role" || item.kind === "subagent-run" || item.kind === "subagent-empty";
                const { status } = item.agent;
                const isLiveEdge = status === "active";
                const color = status === "active" ? "green" : status === "failed" ? "red" : status === "queued" ? "orange" : "neutral";

                return (
                  <g key={`parent-${node.id}`} data-testid="canvas-parent-edge">
                    <path
                      data-testid="canvas-relation-edge"
                      d={researchWirePath(parent, node)}
                      fill="none"
                      stroke={color === "neutral" ? "var(--text-secondary)" : `var(--accent-${color})`}
                      strokeWidth={isLiveEdge ? 2 : 1.5}
                      strokeDasharray={isSubagentEdge || isLiveEdge || status === "queued" ? "6 4" : undefined}
                      strokeLinejoin="round"
                      className={isLiveEdge ? "research-fleet-edge-animated" : undefined}
                      markerEnd={`url(#${canvasId}-arrow-${color})`}
                      opacity={isLiveEdge ? 0.76 : color === "neutral" ? 0.33 : 0.55}
                    />
                  </g>
                );
              })}

            {scene.edges.map(edge => {
              const from = sceneById.get(edge.fromId);
              const to = sceneById.get(edge.toId);
              if (!from || !to) return null;
              return (
                <path
                  key={edge.id}
                  data-testid="canvas-dependency-edge"
                  d={researchWirePath(from, to)}
                  fill="none"
                  stroke="var(--accent-orange)"
                  strokeWidth="1.5"
                  strokeDasharray="4 4"
                  opacity="0.7"
                />
              );
            })}

            {relations
              .filter(relation => relation.kind === "handoff" || sessionParents.get(relation.toExecutionId) !== relation.fromExecutionId)
              .map(relation => {
                const from = sceneById.get(relation.fromExecutionId);
                const to = sceneById.get(relation.toExecutionId);
                if (!from || !to) return null;
                return (
                  <path
                    key={relation.id}
                    data-testid="canvas-relation-edge"
                    d={smoothStepPath(from.x + from.width, from.y + from.height / 2, to.x, to.y + to.height / 2)}
                    fill="none"
                    stroke="var(--accent-orange)"
                    strokeWidth="1.5"
                    strokeDasharray="4 4"
                    opacity="0.65"
                  />
                );
              })}
          </svg>

          {scene.nodes.map(node => {
            const { item } = node;
            if (item.kind === "router") return renderRouterNode(node);
            if (lod !== "detail") return renderCompactNode(node);
            switch (item.kind) {
              case "session":
                return renderSessionCard(node, item.cluster, item.planTask);
              case "plan":
                return renderPlanNode(node, item);
              case "plan-awaiting":
                return (
                  <div key={node.id} style={nodeStyle(node)} data-topology-node={node.id} className="research-canvas-position flex items-center">
                    <div
                      data-testid="canvas-plan-awaiting-node"
                      data-status="queued" className="research-fleet-card research-fleet-card--placeholder h-full w-full"
                    >
                      <span className="text-[11px] font-semibold text-[var(--text-primary)]">先 Plan 后 Work</span>
                      <span className="text-[10px] text-[var(--text-secondary)]">主 Agent 尚未提交执行 Plan，制定 Plan 后显示与 Multi-Agent 的 1:N 对应关系。</span>
                    </div>
                  </div>
                );
              case "plan-task":
                return renderPlanTaskNode(node, item);
              case "subagent-role":
                return renderSubagentRoleNode(node, item);
              case "subagent-empty":
                return (
                  <div key={node.id} style={nodeStyle(node)} data-topology-node={node.id} className="research-canvas-position flex items-center">
                    <div className="research-fleet-card research-fleet-card--subagent h-full w-full">
                      <span className="text-[11px] text-[var(--text-secondary)]">该会话暂无 Subagent 执行记录</span>
                      <button
                        type="button"
                        className="win11-btn self-end px-2 py-0.5 text-[10px] text-[var(--accent-text)]"
                        onClick={() => onAgent(item.cluster.roleObj, item.cluster.sessionExec)}
                      >
                        <Icon path={mdiOpenInNew} size={0.45} />
                        <span>打开会话详情</span>
                      </button>
                    </div>
                  </div>
                );
              case "subagent-run":
                return renderSubagentRunNode(node, item);
            }
          })}
          {showCommEdges && commEdges.length > 0 && <svg width={scene.width} height={scene.height} className="research-comm-arcs" aria-label="智能体通信连线">
            {commEdges.map(edge => {
              const from = sceneById.get(edge.fromNodeId), to = sceneById.get(edge.toNodeId);
              return from && to && <ResearchCommunicationArc key={edge.id} edge={edge} from={from} to={to}
                selected={edge.id === activeCommEdgeId} onSelect={() => openCommunicationEdge(edge)} />;
            })}
          </svg>}
          <ResearchDispatchSky wave={wave} hub={hubNode} nodes={sceneById} size={scene} worldRef={worldRef} />
        </div>

        {/* Bottom-left floating zoom controls */}
        <div className="research-fleet-controls" role="group" aria-label="画布缩放控制">
          <button type="button" onClick={() => zoom(1 / 1.25)} aria-label="缩小画布" title="缩小">
            <Icon path={mdiMagnifyMinusOutline} size={0.62} />
          </button>
          <span data-testid="research-canvas-zoom" className="w-10 text-center font-mono text-[10px] text-[var(--text-secondary)]" aria-label={`缩放 ${Math.round(view.scale * 100)}%`}>
            {Math.round(view.scale * 100)}%
          </span>
          <button type="button" onClick={() => zoom(1.25)} aria-label="放大画布" title="放大">
            <Icon path={mdiMagnifyPlusOutline} size={0.62} />
          </button>
          <button type="button" onClick={fit} aria-label="适应全部节点" title="缩放并居中显示全部智能体">
            <Icon path={mdiFitToPageOutline} size={0.62} />
          </button>
        </div>

        {/* Bottom-right compact SVG minimap */}
        {showMinimap && scene.nodes.length > 0 && (
          <svg className="research-fleet-minimap" width={miniW} height={miniH} aria-hidden="true">
            {scene.nodes.map(node => {
              let fill = "var(--accent-blue)";
              if (node.item.kind === "session") {
                const c = node.item.cluster;
                const live = !(stale && c.sessionExec.source === "observation") && isLive(c.sessionExec.status);
                fill = live ? "var(--accent-green)" : c.isCaptain ? "var(--accent-orange)" : "var(--accent-blue)";
              } else if (node.item.kind === "plan") {
                fill = "var(--accent-primary)";
              } else if (node.item.kind === "plan-task" || node.item.kind === "plan-awaiting") {
                fill = "var(--accent-orange)";
              } else {
                fill = "var(--accent-purple)";
              }
              return (
                <rect
                  key={node.id}
                  x={4 + node.x * miniScale}
                  y={4 + node.y * miniScale}
                  width={Math.max(4, node.width * miniScale)}
                  height={Math.max(3, node.height * miniScale)}
                  rx={2}
                  fill={fill}
                  fillOpacity={0.75}
                  stroke="var(--border-primary)"
                  strokeWidth={0.8}
                />
              );
            })}
            <rect
              x={Math.max(0, 4 - (view.x / Math.max(0.05, view.scale)) * miniScale)}
              y={Math.max(0, 4 - (view.y / Math.max(0.05, view.scale)) * miniScale)}
              width={Math.min(miniW - 2, (size.width / Math.max(0.05, view.scale)) * miniScale)}
              height={Math.min(miniH - 2, (size.height / Math.max(0.05, view.scale)) * miniScale)}
              rx={2}
              fill="none"
              stroke="var(--accent-primary)"
              strokeWidth={1}
              opacity={0.7}
            />
          </svg>
        )}

        {scene.nodes.length === 0 && (
          <div className="absolute inset-0 flex items-center justify-center text-xs text-[var(--text-tertiary)]">没有匹配的节点</div>
        )}
      </div>

      {commOpen && (
        <ResearchCommunicationFeed
          items={communications}
          blackboard={blackboard}
          routerDecisions={routerInfo?.recentDecisions}
          focusRequest={hubFocus}
          focusedMessageIds={activeCommEdgeId === null ? undefined : focusedEdge?.messageIds ?? []}
          onClearPair={() => setActiveCommEdgeId(null)}
          onReplayDecision={routerInfo ? replayDispatch : undefined}
          onOpenEvidence={onOpenEvidence}
          mainSessionId={labelLookups.mainSessionId}
          sessionTitles={mergedSessionTitles}
          taskLabels={labelLookups.taskLabels}
          sessionRoles={labelLookups.sessionRoles}
          sessionTaskLabels={labelLookups.sessionTaskLabels}
          sessionTaskIds={labelLookups.sessionTaskIds}
          planTaskLabels={labelLookups.planTaskLabels}
          planTaskRoles={labelLookups.planTaskRoles}
          onClose={() => {
            setCommOpenOverride(false);
            setActiveCommEdgeId(null);
            setHubFocus(undefined);
            setHighlightedCommSessions(new Set());
          }}
          onHighlightSessions={ids => setHighlightedCommSessions(new Set(ids))}
          onLocateSession={targetSessionId => {
            setHighlightedCommSessions(new Set([targetSessionId]));
            const match = scene.nodes.find(
              node =>
                node.item.kind === "session" &&
                (node.item.cluster.sessionExec.sessionId === targetSessionId ||
                  node.item.cluster.sessionExec.id === targetSessionId),
            );
            if (match) revealNode(match);
          }}
          onOpenSession={targetSessionId => {
            const cluster = clusters.find(
              item => item.sessionExec.sessionId === targetSessionId || item.sessionExec.id === targetSessionId,
            );
            if (cluster) onAgent(cluster.roleObj, cluster.sessionExec);
          }}
        />
      )}
      </div>

      <span className="sr-only" aria-live="polite">
        {hasInlineExpansions ? "下属节点已在拓扑画布中展开，按 Escape 收起。" : ""}
      </span>
    </section>
  );
}
