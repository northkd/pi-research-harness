import type { ResearchWorkbenchRelation } from "@blackbelt-technology/pi-dashboard-shared/research-workbench.js";
import type { CanvasNode, CanvasPoint } from "./research-agent-canvas-layout.js";
import { cleanTaskHeadline, stripCommonTaskPrefix } from "./research-agent-labels.js";
import { buildTopologyGraph, type TopologyCommunicationEdge, type TopologyItem, type TopologyStatus } from "./research-plan-topology.js";

type Graph = ReturnType<typeof buildTopologyGraph>;
type PlanItem = Extract<TopologyItem, { kind: "plan" }>;

export interface ResearchWave {
  id: string;
  code: string;
  title: string;
  fullTitle: string;
  plan?: PlanItem;
  status: TopologyStatus;
  at?: string;
  nodes: TopologyItem[];
  agents: TopologyItem[];
}

export const itemExecution = (item: TopologyItem) => item.kind === "session" ? item.cluster.sessionExec
  : item.kind === "subagent-role" ? item.group.latest
    : item.kind === "subagent-run" ? item.execution : undefined;

export const isFinishedItem = (item: TopologyItem) =>
  item.agent.status === "done" || item.agent.status === "failed" || item.agent.status === "cancelled";

function timeOf(value?: string): number | undefined {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function itemTask(item: TopologyItem, byId: ReadonlyMap<string, TopologyItem>) {
  if (item.kind === "plan-task") return item.rawTask;
  const parent = item.parentId ? byId.get(item.parentId) : undefined;
  if (item.kind === "session" && item.planTask && parent?.kind === "plan") {
    const taskId = item.planTask.id;
    return parent.rawPlan.tasks.find(task => task.id === taskId);
  }
}

export function itemTitle(item: TopologyItem, byId: ReadonlyMap<string, TopologyItem>) {
  const task = itemTask(item, byId);
  return (task && cleanTaskHeadline(task)) || item.agent.label;
}

export function buildResearchWaves(items: readonly TopologyItem[], leadId: string | undefined, projectFolder?: string) {
  const byId = new Map(items.map(item => [item.id, item]));
  const children = new Map<string, TopologyItem[]>();
  const rootPlanByItem = new Map<string, PlanItem | undefined>();
  const waveByItem = new Map<string, string>();
  function rootPlan(item: TopologyItem, visiting = new Set<string>()): PlanItem | undefined {
    if (rootPlanByItem.has(item.id)) return rootPlanByItem.get(item.id);
    if (visiting.has(item.id) || item.id === leadId) return undefined;
    visiting.add(item.id);
    const parent = item.parentId ? byId.get(item.parentId) : undefined;
    const root = (parent && rootPlan(parent, visiting)) ?? (item.kind === "plan" ? item : undefined);
    rootPlanByItem.set(item.id, root);
    return root;
  }

  const topPlans = items.filter((item): item is PlanItem => item.kind === "plan" && rootPlan(item) === item);
  const grouped = new Map<string, TopologyItem[]>();
  for (const item of items) {
    if (item.parentId && item.kind !== "router") {
      const siblings = children.get(item.parentId) ?? [];
      siblings.push(item);
      children.set(item.parentId, siblings);
    }
    if (item.id === leadId || item.kind === "router" || item.kind === "subagent-empty") continue;
    const root = rootPlan(item);
    const id = root?.id ?? "standalone";
    waveByItem.set(item.id, id);
    if (item === root) continue;
    const group = grouped.get(id) ?? [];
    group.push(item);
    grouped.set(id, group);
  }

  const waves = topPlans.map(plan => makeWave(plan.id, plan));
  if (waves.length === 0 || grouped.has("standalone")) waves.push(makeWave("standalone"));
  function makeWave(id: string, plan?: PlanItem): Omit<ResearchWave, "code" | "title"> {
    const group = grouped.get(id) ?? [];
    const agents = group.filter(item => item.kind === "session" || item.kind === "plan-task" || item.kind === "subagent-run"
      || (item.kind === "subagent-role" && !children.get(item.id)?.some(child => child.kind === "subagent-run")));
    const nodes = plan
      ? group.filter(item => item.parentId === plan.id)
      : group.filter(item => item.kind === "session" || item.kind === "plan-awaiting"
        || (item.kind === "subagent-role" && item.parentId === leadId));
    const states = new Set(agents.map(item => item.agent.status));
    const status = states.has("active") ? "active" : states.has("failed") ? "failed" : states.has("queued") ? "queued"
      : plan?.agent.status ?? (states.has("done") ? "done" : states.has("cancelled") ? "cancelled" : "idle");
    const at = plan?.rawPlan.updatedAt ?? plan?.rawPlan.createdAt
      ?? agents.map(item => {
        const row = itemExecution(item);
        return row?.lastActivityAt ?? row?.endedAt ?? row?.startedAt ?? "";
      }).sort().at(-1);
    return { id, fullTitle: plan?.agent.label ?? "独立协作", plan, status, at, nodes, agents };
  }
  const titles = stripCommonTaskPrefix(waves.map(wave => wave.fullTitle), projectFolder);
  const ordered = waves.sort((a, b) =>
    (timeOf(a.plan?.rawPlan.createdAt ?? a.at) ?? 0) - (timeOf(b.plan?.rawPlan.createdAt ?? b.at) ?? 0));
  const labeled = ordered.map((wave, index) => ({
    ...wave, code: `W${index + 1}`, title: titles.get(wave.fullTitle) ?? wave.fullTitle,
  })).reverse().sort((a, b) => Number(b.status === "active") - Number(a.status === "active"));
  return { waves: labeled, byId, children, waveByItem };
}

export const NODE_WIDTH = 228;
export const NODE_HEIGHT = 62;
const LEFT = 36;
const TOP = 144;
const STEP_GAP = 108;
const ROW_GAP = 20;
const LANE_INSET = 14;

interface Lane extends Omit<CanvasNode, "id"> { label: string }
interface MetroWire {
  id: string;
  fromId: string;
  toId: string;
  kind: "branch" | "dependency" | "handoff";
  path: string;
}
interface PeerChord {
  edge: TopologyCommunicationEdge;
  fromId: string;
  toId: string;
  path: string;
  badge: CanvasPoint;
}

function roundedMetro(points: CanvasPoint[]): string {
  const first = points[0]!;
  const last = points.at(-1)!;
  const path = [`M ${first.x} ${first.y}`];
  for (let i = 1; i < points.length - 1; i += 1) {
    const before = points[i - 1]!, point = points[i]!, after = points[i + 1]!;
    const radius = Math.min(12, Math.hypot(point.x - before.x, point.y - before.y) / 2,
      Math.hypot(after.x - point.x, after.y - point.y) / 2);
    path.push(`L ${point.x + Math.sign(before.x - point.x) * radius} ${point.y + Math.sign(before.y - point.y) * radius}`,
      `Q ${point.x} ${point.y} ${point.x + Math.sign(after.x - point.x) * radius} ${point.y + Math.sign(after.y - point.y) * radius}`);
  }
  return [...path, `L ${last.x} ${last.y}`].join(" ");
}

const centerY = (node: CanvasNode) => node.y + node.height / 2;

function metroPath(a: CanvasNode, b: CanvasNode, bypassY: number) {
  const y1 = centerY(a), y2 = centerY(b);
  if (a.x === b.x) {
    const port = a.x + a.width, rail = port + 38;
    return roundedMetro([{ x: port, y: y1 }, { x: rail, y: y1 }, { x: rail, y: y2 }, { x: port, y: y2 }]);
  }
  const forward = a.x < b.x;
  const direction = forward ? 1 : -1;
  const x1 = forward ? a.x + a.width : a.x;
  const x2 = forward ? b.x : b.x + b.width;
  if (Math.abs(a.x - b.x) > NODE_WIDTH + STEP_GAP + 1) {
    const out = x1 + direction * 48, into = x2 - direction * 48;
    return roundedMetro([{ x: x1, y: y1 }, { x: out, y: y1 }, { x: out, y: bypassY },
      { x: into, y: bypassY }, { x: into, y: y2 }, { x: x2, y: y2 }]);
  }
  if (y1 === y2) return `M ${x1} ${y1} H ${x2}`;
  const mid = (x1 + x2) / 2;
  return roundedMetro([{ x: x1, y: y1 }, { x: mid, y: y1 }, { x: mid, y: y2 }, { x: x2, y: y2 }]);
}

export function layoutResearchTopology({
  graph, wave, waves, leadId, macro, nodes: visible, relations, waveByItem,
}: {
  graph: Graph;
  wave: ResearchWave;
  waves: readonly ResearchWave[];
  leadId?: string;
  macro: boolean;
  nodes: readonly TopologyItem[];
  relations: readonly ResearchWorkbenchRelation[];
  waveByItem: ReadonlyMap<string, string>;
}) {
  const columns = new Map<number, string[]>();
  const prerequisites = new Map<string, string[]>();
  const waveNodeIds = new Set(wave.nodes.map(item => item.id));
  for (const { fromId, toId } of graph.dependencyEdges) {
    if (!waveNodeIds.has(fromId) || !waveNodeIds.has(toId)) continue;
    const sources = prerequisites.get(toId) ?? [];
    sources.push(fromId);
    prerequisites.set(toId, sources);
  }
  const stageById = new Map<string, number>();
  function depth(id: string, visiting = new Set<string>()): number {
    const known = stageById.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const item = byId.get(id);
    const sources = prerequisites.get(id) ?? [];
    const parent = item?.parentId;
    const dependencies = parent && waveNodeIds.has(parent) ? [...sources, parent] : sources;
    const step = 1 + Math.max(0, ...dependencies.map(source => depth(source, visiting)));
    visiting.delete(id);
    stageById.set(id, step);
    return step;
  }
  const byId = new Map(wave.nodes.map(item => [item.id, item]));
  if (macro) {
    const perCol = Math.ceil(waves.length / (waves.length > 4 ? 2 : 1));
    waves.forEach((row, index) => {
      const step = Math.floor(index / perCol) + 1;
      const ids = columns.get(step) ?? [];
      ids.push(row.id);
      columns.set(step, ids);
    });
  } else {
    for (const item of visible) {
      const step = depth(item.id);
      const ids = columns.get(step) ?? [];
      ids.push(item.id);
      columns.set(step, ids);
    }
  }

  const rowHeight = NODE_HEIGHT + (macro ? 24 : ROW_GAP);
  const height = NODE_HEIGHT + (Math.max(1, ...Array.from(columns.values(), ids => ids.length)) - 1) * rowHeight;
  const nodes = new Map<string, CanvasNode>();
  const lanes: Lane[] = [];
  function place(id: string, x: number, y: number, nodeHeight = NODE_HEIGHT) {
    nodes.set(id, { id, x, y, width: NODE_WIDTH, height: nodeHeight });
  }
  if (leadId) {
    place("router-hub", LEFT, 24, 64);
    place(leadId, LEFT, TOP + (height - NODE_HEIGHT) / 2);
  }
  const last = Math.max(1, ...columns.keys());
  for (const [step, ids] of [...columns].sort(([a], [b]) => a - b)) {
    const x = LEFT + (NODE_WIDTH + STEP_GAP) * (leadId ? step : step - 1);
    const columnHeight = NODE_HEIGHT + (ids.length - 1) * rowHeight;
    const y = TOP + (macro ? 0 : (height - columnHeight) / 2);
    ids.forEach((id, index) => place(id, x, y + index * rowHeight));
    if (!macro) {
      const merge = step === last && ids.some(id => (prerequisites.get(id)?.length ?? 0) > 1);
      lanes.push({ x: x - LANE_INSET, y: TOP - LANE_INSET, width: NODE_WIDTH + LANE_INSET * 2, height: height + LANE_INSET * 2,
        label: merge ? `汇合验收 · ${ids.length}` : `步骤 ${step} · ${ids.length} 项` });
    }
  }

  const wires: MetroWire[] = [];
  const linked = new Set<string>();
  function wire(fromId: string, toId: string, kind: MetroWire["kind"]) {
    if (fromId === toId || linked.has(JSON.stringify([fromId, toId]))) return;
    const from = nodes.get(fromId), to = nodes.get(toId);
    if (!from || !to) return;
    const id = JSON.stringify([fromId, toId]);
    linked.add(id);
    wires.push({ id, fromId, toId, kind, path: metroPath(from, to, TOP + height + 30) });
  }
  if (macro && leadId) for (const row of waves) wire(leadId, row.id, "branch");
  if (!macro) {
    for (const { fromId, toId } of graph.dependencyEdges) wire(fromId, toId, "dependency");
    for (const item of visible) {
      if (item.parentId === wave.plan?.id) {
        if (leadId && !(prerequisites.get(item.id)?.length)) wire(leadId, item.id, "branch");
      } else if (item.parentId) wire(item.parentId, item.id, "branch");
    }
    for (const relation of relations) {
      if (relation.kind === "handoff") wire(relation.fromExecutionId, relation.toExecutionId, "handoff");
    }
  }

  const chords: PeerChord[] = [];
  const chordOffsets = new Map<string, number>();
  for (const edge of graph.commEdges) {
    const fromId = macro ? waveByItem.get(edge.fromNodeId) ?? edge.fromNodeId : edge.fromNodeId;
    const toId = macro ? waveByItem.get(edge.toNodeId) ?? edge.toNodeId : edge.toNodeId;
    const a = nodes.get(fromId), b = nodes.get(toId);
    if (!a || !b || fromId === toId || (macro && !edge.crossPlan)) continue;
    const sameColumn = a.x === b.x;
    const key = sameColumn ? `column:${a.x}` : "below";
    const offset = chordOffsets.get(key) ?? 0;
    chordOffsets.set(key, offset + 1);
    if (sameColumn) {
      const x = a.x, y1 = centerY(a), y2 = centerY(b);
      const spread = 59 + (offset % 3) * 13;
      chords.push({ edge, fromId, toId, path: `M ${x} ${y1} C ${x - spread} ${y1}, ${x - spread} ${y2}, ${x} ${y2}`,
        badge: { x: x - spread * .75, y: (y1 + y2) / 2 + (offset % 3) * 6 } });
    } else {
      const [left, right] = a.x < b.x ? [a, b] : [b, a];
      // Leave each node through its outer gutter so the arc stays clear of lower rows.
      const x1 = left.x + left.width, x2 = right.x, y1 = centerY(left), y2 = centerY(right);
      const rail1 = x1 + 30, rail2 = x2 - 30, floor = TOP + height + 56 + offset * 26;
      const path = `M ${x1} ${y1} C ${rail1} ${y1}, ${rail1} ${y1}, ${rail1} ${y1 + 20} V ${floor - 18} Q ${rail1} ${floor} ${rail1 + 18} ${floor} H ${rail2 - 18} Q ${rail2} ${floor} ${rail2} ${floor - 18} V ${y2 + 20} C ${rail2} ${y2}, ${rail2} ${y2}, ${x2} ${y2}`;
      chords.push({ edge, fromId, toId, path, badge: { x: (rail1 + rail2) / 2, y: floor } });
    }
  }
  return {
    nodes, lanes, wires, chords,
    width: Math.max(280, ...Array.from(nodes.values(), node => node.x + node.width + LEFT)),
    height: Math.max(TOP + height + 52, ...chords.map(chord => chord.badge.y + 28)),
  };
}

export function researchTimeline(waves: readonly ResearchWave[], byId: ReadonlyMap<string, TopologyItem>, now = Date.now()) {
  const bounds = new Map(waves.flatMap(wave => wave.agents.map(item => {
    const task = itemTask(item, byId);
    const execution = itemExecution(item);
    const start = timeOf(task?.startedAt ?? task?.launchedAt ?? execution?.startedAt ?? task?.createdAt);
    const finish = timeOf(task?.finishedAt ?? execution?.endedAt);
    const end = finish ?? (item.agent.status === "active" && start !== undefined ? Math.max(now, start) : start);
    return [item.id, { start, end }] as const;
  })));
  const valid = Array.from(bounds.values()).flatMap(({ start, end }) => [start, end].filter(value => value !== undefined));
  const first = Math.min(...valid), last = Math.max(...valid);
  const span = last - first;
  const toPercent = (value: number) => (value - first) / span * 100;
  return new Map(Array.from(bounds, ([id, { start, end }]) => {
    const actual = start !== undefined && end !== undefined && end > start && span > 0;
    const left = start !== undefined && span > 0 ? Math.min(98, toPercent(start)) : 0;
    const width = actual ? Math.max(2, toPercent(end) - left) : Math.min(100 - left, start === undefined ? 12 : 4);
    return [id, { left, width, start, end, estimated: !actual }] as const;
  }));
}
