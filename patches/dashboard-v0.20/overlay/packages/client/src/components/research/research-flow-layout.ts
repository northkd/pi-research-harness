import type { FlowAgent, FlowEdge, FlowPartition } from "./research-flow-graph.js";

export const FLOW_LAYOUTS = [["lr", "左→右 DAG"], ["tb", "上→下因果 DAG"], ["lanes", "角色 × 阶段泳道"]] as const;
export type FlowLayoutMode = typeof FLOW_LAYOUTS[number][0];

export const CARD_WIDTH = 224;
export const CARD_HEIGHT = 86;
const CARD_STEP = 99;
const FRAME_GAP = 26;
export const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export interface Point { x: number; y: number }
export interface Size { width: number; height: number }
export interface Rect extends Point, Size {}
export interface FlowLayoutInput { partition: FlowPartition; agents: FlowAgent[] }
interface Band extends Rect { kind: "column" | "stage" | "lane"; label?: string; layer?: number; count?: number }
interface PartitionLayout extends Size { positions: Map<string, Point>; bands: Band[] }
interface Frame extends Rect, FlowLayoutInput, PartitionLayout {}
export interface FlowGeometry extends Size {
  frames: Frame[];
  positions: Map<string, Point>;
  routing: Rect;
  routeGutters: Map<string, Point>;
}

function groupFamilies(agents: FlowAgent[], edges: FlowEdge[]) {
  const families = new Map<string, FlowAgent[]>();
  const layers: FlowAgent[][] = [];
  const representatives = new Map(agents.map(agent => [agent.id, agent.familyId]));
  for (const agent of agents) {
    if (agent.familyId === agent.id) (layers[agent.layer] ??= []).push(agent);
    const related = families.get(agent.familyId);
    if (related) related.push(agent);
    else families.set(agent.familyId, [agent]);
  }
  const buckets = Array.from(layers, group => group ?? []);
  const links = edges.flatMap(({ from, to }) => {
    const a = representatives.get(from), b = representatives.get(to);
    return a && b && a !== b ? [[a, b] as const] : [];
  });
  const depth = new Map(buckets.flatMap((group, index) => group.map(agent => [agent.id, index] as const)));
  const forward = buckets.slice(1).map((_, index) => index + 1);
  for (const backwards of [false, true, false]) {
    for (const layer of backwards ? [...forward].reverse() : forward) {
      const order = new Map(buckets.flatMap(group => group.map((agent, index) => [agent.id, (index + 0.5) / group.length] as const)));
      const barycenter = (agent: FlowAgent) => {
        const neighbors = links.filter(link => link[backwards ? 0 : 1] === agent.id)
          .map(link => link[backwards ? 1 : 0]).filter(id => depth.get(id) !== layer);
        return neighbors.length ? neighbors.reduce((sum, id) => sum + (order.get(id) ?? 0), 0) / neighbors.length : order.get(agent.id) ?? 0;
      };
      const group = buckets[layer]!;
      const centers = new Map(group.map(agent => [agent.id, barycenter(agent)]));
      group.sort((a, b) => centers.get(a.id)! - centers.get(b.id)!);
    }
  }
  return buckets.map(group => group.map(agent => families.get(agent.id)!));
}

function horizontal({ agents, partition }: FlowLayoutInput): PartitionLayout {
  const positions = new Map<string, Point>();
  const bands: Band[] = [];
  const stages = groupFamilies(agents, partition.edges).map(families => {
    const primary = families.map(family => family.filter(agent => agent.id === agent.familyId || (agent.kind === "sub" && agent.parentId === agent.familyId)));
    const nested = families.flatMap(family => family.filter(agent => agent.id !== agent.familyId && !(agent.kind === "sub" && agent.parentId === agent.familyId)));
    const primaryHeight = primary.reduce((sum, family) => sum + family.length * CARD_STEP + 4, 0) - 17;
    return { primary, nested, primaryHeight, count: families.reduce((sum, family) => sum + family.length, 0),
      width: nested.length ? 509 : 252, height: Math.max(primaryHeight, nested.length * CARD_STEP - 13, CARD_HEIGHT) };
  });
  const height = Math.max(...stages.map(stage => stage.height)) + 111;
  let x = 15;
  stages.forEach(({ primary, nested, primaryHeight, width, count }, layer) => {
    bands.push({ kind: "column", x, y: 49, width, height: height - 65, layer, count });
    let y = 86 + (height - 111 - primaryHeight) / 2;
    for (const family of primary) {
      family.forEach((agent, index) => positions.set(agent.id, { x: x + (index ? 22 : 13), y: y + index * CARD_STEP }));
      y += family.length * CARD_STEP + 4;
    }
    nested.sort((a, b) => positions.get(a.familyId)!.y - positions.get(b.familyId)!.y);
    let previous = 86 - CARD_STEP;
    nested.forEach((agent, index) => {
      const ceiling = height - 25 - CARD_HEIGHT - (nested.length - index - 1) * CARD_STEP;
      const y = clamp(positions.get(agent.familyId)!.y, previous + CARD_STEP, ceiling);
      positions.set(agent.id, { x: x + 271, y });
      previous = y;
    });
    x += width + 18;
  });
  return { width: x - 3, height, positions, bands };
}

function vertical({ agents, partition }: FlowLayoutInput): PartitionLayout {
  const positions = new Map<string, Point>();
  const bands: Band[] = [];
  const stages = groupFamilies(agents, partition.edges);
  const width = Math.max(...stages.map(group => group.length)) * 252 + 32;
  let y = 48;
  stages.forEach((families, layer) => {
    const height = Math.max(1, ...families.map(family => family.length)) * CARD_STEP + 32;
    bands.push({ kind: "stage", x: 14, y, width: width - 28, height, layer, count: families.reduce((sum, family) => sum + family.length, 0) });
    const start = (width - families.length * 252) / 2 + 14;
    families.forEach((family, column) => {
      family.forEach((agent, row) => positions.set(agent.id, { x: start + column * 252 + (row ? 12 : 0), y: y + 36 + row * CARD_STEP }));
    });
    y += height + 20;
  });
  return { width, height: y - 4, positions, bands };
}

const roleGroups: [string, string[]][] = [
  ["调度与运维", ["主控协调", "项目主控", "主线监督", "HPC 邮件", "HPC 运维"]],
  ["数值计算", ["数值计算", "数据核对", "数据验证"]],
  ["理论推导", ["理论推导"]],
  ["文献调研", ["文献调研", "资料调研"]],
  ["反例与审计", ["反例核查", "审稿核验", "对抗评审", "代码审查", "证据审计"]],
  ["综合验收", ["综合验收"]],
];
const laneByRole = new Map(roleGroups.flatMap(([label, roles]) => roles.map(role => [role, label] as const)));

function swimlanes({ agents }: FlowLayoutInput, view: Size): PartitionLayout {
  const positions = new Map<string, Point>();
  const bands: Band[] = [];
  const stageCount = Math.max(...agents.map(agent => agent.layer)) + 1;
  const lanes = new Map<string, FlowAgent[][]>(roleGroups.map(([name]) => [name, Array.from({ length: stageCount }, () => [])]));
  for (const agent of agents) {
    const name = agent.kind === "main" || agent.kind === "supervisor" ? "调度与运维" : laneByRole.get(agent.role) ?? agent.role;
    let row = lanes.get(name);
    if (!row) {
      row = Array.from({ length: stageCount }, () => []);
      lanes.set(name, row);
    }
    row[agent.layer]!.push(agent);
  }
  const rows = [...lanes].filter(([, cells]) => cells.some(cell => cell.length));
  const maxPerStage = Array.from({ length: stageCount }, (_, stage) => Math.max(...rows.map(([, cells]) => cells[stage]!.length)));
  const rowHeights = (columns: number[]) => rows.map(([, cells]) => Math.max(1, ...cells.map((cell, i) => Math.ceil(cell.length / columns[i]!))) * CARD_STEP + 12);
  let columns = maxPerStage.map(() => 1);
  let bestFit = 0;
  for (const rowsPerCell of [5, 4, 3, 2]) {
    const candidate = maxPerStage.map(count => clamp(Math.ceil(count / rowsPerCell), 1, 4));
    const neededWidth = 126 + candidate.reduce((sum, count) => sum + count * 240 + 18, 0);
    const neededHeight = rowHeights(candidate).reduce((sum, height) => sum + height + 11, 85);
    const fit = Math.min(view.width / neededWidth, view.height / neededHeight);
    if (fit > bestFit) {
      bestFit = fit;
      columns = candidate;
    }
  }
  let width = 126;
  const starts = columns.map(count => {
    const start = width;
    width += count * 240 + 18;
    return start;
  });
  const heights = rowHeights(columns);
  let y = 82;
  rows.forEach(([label, cells], row) => {
    const height = heights[row]!;
    bands.push({ kind: "lane", x: 13, y, width: width - 26, height, label });
    cells.forEach((cell, stage) => cell.forEach((agent, index) => {
      const count = columns[stage]!;
      positions.set(agent.id, {
        x: starts[stage]! + index % count * 240,
        y: y + 10 + Math.floor(index / count) * CARD_STEP,
      });
    }));
    y += height + 11;
  });
  const height = y + 3;
  columns.forEach((count, layer) => bands.push({ kind: "column", x: starts[layer]! - 11, y: 48, width: count * 240 + 5,
    height: height - 64, layer, count: rows.reduce((sum, [, cells]) => sum + cells[layer]!.length, 0) }));
  return { width, height, positions, bands };
}

export function layoutFlow(mode: FlowLayoutMode, inputs: FlowLayoutInput[], routerId: string, view: Size, supervisorIds: readonly string[] = []): FlowGeometry {
  const above = mode === "tb";
  const routeWidth = CARD_WIDTH + 24, routeHeight = CARD_HEIGHT + 38;
  const routeGap = 54;
  const positions = new Map<string, Point>();
  const routeGutters = new Map<string, Point>();
  const laneGrid = mode === "lanes" && inputs.length > 1;
  const layouts = inputs.map(input => {
    const layout = mode === "tb" ? vertical(input) : mode === "lr" ? horizontal(input) : swimlanes(input, view);
    return { ...input, ...layout };
  });
  const leftWidth = laneGrid ? Math.max(...layouts.filter((_, index) => index % 2 === 0).map(frame => frame.width)) : 0;
  let width = routeWidth, height = routeHeight, next = laneGrid ? FRAME_GAP : 0;
  const frames = layouts.map((layout, index) => {
    const right = laneGrid && index % 2 === 1;
    const x = above ? next : routeWidth + routeGap + (right ? leftWidth + FRAME_GAP : 0);
    const y = above ? routeHeight + routeGap : next;
    width = Math.max(width, x + layout.width);
    height = Math.max(height, y + layout.height);
    if (!laneGrid || right) next = (above ? width : height) + FRAME_GAP;
    if (right) routeGutters.set(layout.partition.main.id, { x: x - FRAME_GAP / 2, y: y - FRAME_GAP / 2 });
    for (const [id, point] of layout.positions) positions.set(id, { x: point.x + x, y: point.y + y });
    return { ...layout, x, y };
  });
  const entries = frames.map(frame => positions.get(frame.partition.main.id)!);
  const first = entries[0]!, last = entries.at(-1)!;
  const controlIds = [routerId, ...supervisorIds];
  if (above) {
    const stepX = CARD_WIDTH + 18;
    const totalSpan = CARD_WIDTH + (controlIds.length - 1) * stepX;
    const centerX = (first.x + last.x) / 2 + CARD_WIDTH / 2;
    const startX = controlIds.length === 1
      ? (first.x + last.x) / 2
      : Math.max(12, centerX - totalSpan / 2);
    controlIds.forEach((id, index) => {
      const x = startX + index * stepX;
      positions.set(id, { x, y: 26 });
      width = Math.max(width, x + CARD_WIDTH + 12);
    });
  } else {
    const totalSpan = CARD_HEIGHT + (controlIds.length - 1) * CARD_STEP;
    const centerY = (first.y + last.y) / 2 + CARD_HEIGHT / 2;
    const startY = controlIds.length === 1
      ? (first.y + last.y) / 2
      : Math.max(28, centerY - totalSpan / 2);
    controlIds.forEach((id, index) => {
      const y = startY + index * CARD_STEP;
      positions.set(id, { x: 12, y });
      height = Math.max(height, y + CARD_HEIGHT + 12);
    });
  }
  return { frames, width, height, positions, routeGutters, routing: { x: 0, y: 0, width: above ? width : routeWidth, height: above ? routeHeight : height } };
}

export function flowEdgePath(edge: FlowEdge, from: Point, to: Point, index: number, mode: FlowLayoutMode, gutter?: Point) {
  const fx = from.x + CARD_WIDTH / 2, fy = from.y + CARD_HEIGHT / 2;
  const tx = to.x + CARD_WIDTH / 2, ty = to.y + CARD_HEIGHT / 2;
  const dx = tx - fx, dy = ty - fy;
  if (gutter) {
    // Route behind the left column through the gaps above and beside the destination.
    const start = from.x + CARD_WIDTH;
    const turn = start + 28;
    const { x, y } = gutter;
    return `M${start} ${fy} C${turn} ${fy},${turn} ${y},${turn + 8} ${y} H${x - 8} Q${x} ${y},${x} ${y + 8} V${ty - 8} Q${x} ${ty},${x + 8} ${ty} H${to.x}`;
  }
  if (edge.kind === "peer") {
    const reach = 24 + index % 5 * 9;
    if (Math.abs(dx) < CARD_WIDTH + 16) {
      const useLeft = index % 2 === 0 && mode !== "lanes";
      const a = useLeft ? from.x : from.x + CARD_WIDTH, b = useLeft ? to.x : to.x + CARD_WIDTH;
      const rail = useLeft ? Math.min(a, b) - reach * 1.5 : Math.max(a, b) + reach * 1.5;
      return `M${a} ${fy} C${rail} ${fy - 12},${rail} ${ty + 12},${b} ${ty}`;
    }
    const above = index % 2 === 0;
    const a = above ? from.y : from.y + CARD_HEIGHT, b = above ? to.y : to.y + CARD_HEIGHT;
    const rail = above ? Math.min(a, b) - reach : Math.max(a, b) + reach;
    return `M${fx} ${a} C${fx} ${rail},${tx} ${rail},${tx} ${b}`;
  }
  if (edge.kind === "branch" && Math.abs(dx) < 40) {
    const rail = Math.min(from.x, to.x) - 8 - index % 3 * 3;
    return `M${from.x} ${fy} C${rail} ${fy},${rail} ${ty},${to.x} ${ty}`;
  }
  const offset = (index % 4 - 1.5) * 5;
  const isControlEdge = edge.kind === "route" || edge.kind === "supervise";
  if (mode === "tb" || (!isControlEdge && Math.abs(dx) < CARD_WIDTH)) {
    const direction = Math.sign(dy) || 1;
    const start = fy + direction * CARD_HEIGHT / 2, end = ty - direction * CARD_HEIGHT / 2;
    const mid = (start + end) / 2 + offset;
    return `M${fx + offset} ${start} C${fx + offset} ${mid},${tx + offset} ${mid},${tx + offset} ${end}`;
  }
  const direction = Math.sign(dx) || 1;
  const start = fx + direction * CARD_WIDTH / 2, end = tx - direction * CARD_WIDTH / 2;
  const mid = (start + end) / 2;
  return `M${start} ${fy + offset} C${mid} ${fy + offset},${mid} ${ty + offset},${end} ${ty + offset}`;
}
