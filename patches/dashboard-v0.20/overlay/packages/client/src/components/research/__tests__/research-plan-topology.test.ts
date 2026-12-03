import { describe, expect, it } from "vitest";
import {
  buildTopologyGraph,
  humanPlanTitle,
  layoutTopologyTree,
  normalizeWorkState,
  planTaskStatusMeta,
  summarizePlan,
  summarizePlansForScope,
  type TopologySessionCluster,
} from "../research-plan-topology.js";
import type { CollaborationPlan } from "../use-research-collaboration.js";
import { fitGraph, layoutStagedTopology, zoomGraphAt } from "../research-agent-canvas-layout.js";
import { isOpaqueSessionId, researchRoleLabel, stripCommonTaskPrefix } from "../research-agent-labels.js";

function cluster(id: string, isCaptain = false, parentId?: string): TopologySessionCluster {
  const sessionId = `s-${id}`;
  return {
    sessionExec: {
      id: `session-${sessionId}`,
      sessionId,
      kind: "pi-session",
      status: id === "ended" ? "ended" : "idle",
      source: "workflow-record",
      evidence: [],
      parentExecutionId: parentId ? `session-s-${parentId}` : undefined,
    },
    title: `会话 ${id}`,
    roleObj: { name: id, skills: [] },
    isCaptain,
    childSubs: [
      { id: `sub-${id}-1`, kind: "native-subagent", parentExecutionId: `session-${sessionId}`, role: "worker", status: "completed", source: "observation", evidence: [] },
    ],
    childRoleGroups: [
      {
        roleName: "worker",
        roleObj: { name: "worker", skills: [] },
        executions: [
          { id: `sub-${id}-1`, kind: "native-subagent", parentExecutionId: `session-${sessionId}`, role: "worker", status: "completed", source: "observation", evidence: [] },
          { id: `sub-${id}-2`, kind: "native-subagent", parentExecutionId: `session-${sessionId}`, role: "worker", status: "running", source: "observation", evidence: [] },
        ],
        latest: { id: `sub-${id}-2`, kind: "native-subagent", parentExecutionId: `session-${sessionId}`, role: "worker", status: "running", source: "observation", evidence: [] },
      },
    ],
  };
}

describe("research-plan-topology", () => {
  it("shortens shared task prefixes across separators while keeping unrelated titles", () => {
    const titles = [
      "Na掺杂空位 | 显式占位方法查新",
      "Na掺杂空位 | Ti 132 条有向端点核对",
      "Na掺杂空位｜BVPA 与 BVSE 占位证据",
      "Na掺杂空位：固定绕行路径实算",
      "Na掺杂空位: 复核数值",
      "Na掺杂空位—整理结果",
      "Na掺杂空位 - 核对证据",
      "孤立前缀：独立任务",
      "Na掺杂空位 | ",
      "实验设计",
    ];
    expect([...stripCommonTaskPrefix(titles).values()]).toEqual([
      "显式占位方法查新", "Ti 132 条有向端点核对", "BVPA 与 BVSE 占位证据",
      "固定绕行路径实算", "复核数值", "整理结果", "核对证据", ...titles.slice(-3),
    ]);
    expect(stripCommonTaskPrefix([titles[0]!, titles[0]!]).get(titles[0]!)).toBe(titles[0]);
  });

  it("recognizes the project folder as a task prefix with or without a separator", () => {
    const titles = ["4-掺杂造空位 固定绕行路径实算", "4-掺杂造空位｜核对端点", "4-掺杂造空位复核数值", "结果汇总"];
    expect([...stripCommonTaskPrefix(titles, "4-掺杂造空位").values()]).toEqual([
      "固定绕行路径实算", "核对端点", "复核数值", "结果汇总",
    ]);
    expect(stripCommonTaskPrefix(["Labelling data"], "Lab").get("Labelling data")).toBe("Labelling data");
  });

  it("normalizes known role ids and aliases while preserving other role labels", () => {
    const roles = {
      literature: "文献调研", "research-literature": "文献调研",
      numerics: "数值计算", "research-numerics": "数值计算",
      theory: "理论推导", "research-theory": "理论推导",
      critic: "对抗评审", "research-critic": "对抗评审",
      validation: "数据验证", design: "方案设计", reviewer: "代码审查",
      worker: "执行器", scout: "快速侦察", researcher: "资料调研",
      "hpc-mail-courier": "HPC 邮件", "evidence-auditor": "证据审计", "research-coordinator": "主控协调",
      "评审员": "评审员", "custom-role": "custom-role",
    };
    for (const [role, label] of Object.entries(roles)) expect(researchRoleLabel(role)).toBe(label);
    expect(researchRoleLabel(" Research-Numerics ")).toBe("数值计算");
  });

  it("lets oversized scenes fit below 28% without further zooming out", () => {
    const fitted = fitGraph({ width: 2400, height: 960 }, { width: 480, height: 400 });
    expect(fitted.scale).toBeLessThan(0.28);
    const pointer = { x: 240, y: 200 };
    const view = zoomGraphAt({ x: 0, y: 0, scale: 1 }, pointer, 0.1, fitted.scale);
    expect(view.scale).toBe(fitted.scale);
    expect(zoomGraphAt(view, pointer, 0.8, fitted.scale)).toBe(view);
    expect(zoomGraphAt(view, pointer, 0.8)).toBe(view);
  });

  it("perches the observer above the lead and builds real steps from DAG depth and stage", () => {
    const plan: CollaborationPlan = {
      id: "wave", parentSessionId: "s-main",
      routerDecision: { decisionId: "r1", decidedAt: "2026-12-03T04:00:00Z", routerModelObserved: "cliproxy/sqface-deepseek-flash",
        providerChannel: "sqface", route: "research_dispatch", topology: "staged_handoff", reason: "独立复核",
        fallbackUsed: true, latencyMs: 580 },
      tasks: [
        { id: "verify", role: "reviewer", task: "复核初始结果", status: "failed", stage: "2-experiment", dependsOn: ["a"] },
        ...Array.from({ length: 11 }, (_, i) => ({
          id: i === 0 ? "a" : `work-${i}`, role: "worker", task: `任务 ${i + 1}`, stage: "2-experiment",
          status: i === 0 ? "completed" : i === 1 ? "running" : "queued", modelTier: "worker" as const,
        })),
        { id: "write", role: "writer", task: "撰写文稿", status: "queued", stage: "5-writing" },
      ],
    };
    const graph = buildTopologyGraph({ clusters: [{ ...cluster("main", true), childSubs: [], childRoleGroups: [] }], plans: [plan], relations: [],
      collapsedPlanIds: new Set(), expandedSessionIds: new Set(), expandedRoleKeys: new Set() });
    const scene = layoutStagedTopology(graph.items, graph.dependencyEdges);
    const main = scene.nodes.find(node => node.id === "session-s-main")!;
    const hub = scene.nodes.find(node => node.id === "router-hub")!;
    const first = scene.nodes.find(node => node.id === "plan-task:wave:a")!;
    const verify = scene.nodes.find(node => node.id === "plan-task:wave:verify")!;
    expect(hub.item).toMatchObject({ kind: "router", stepIndex: null });
    expect(hub.x).toBe(main.x);
    expect(main.y - (hub.y + hub.height)).toBeGreaterThanOrEqual(60);
    expect(main.x + main.width).toBeLessThan(first.x);
    expect(first.item).toMatchObject({ stepIndex: 1, stepLabel: "步骤 1", stageLabel: "实验与验证" });
    expect(verify.item.stepIndex).toBeGreaterThan(first.item.stepIndex);
    expect(scene.edges).toContainEqual({ id: "dep:wave:a->verify", fromId: first.id, toId: verify.id });
    expect(graph.routerInfo).toMatchObject({ providerChannel: "sqface", fallbackUsed: true,
      fallbackChain: ["OC", "Sqface", "官方"], latestDecision: { decisionId: "r1" } });
    expect(graph.routerInfo?.dispatchedTargetIds).toContain(first.id);
    expect(graph.steps.map(step => step.label)).toEqual(["主控", "步骤 1", "步骤 2"]);
    expect(graph.steps[1]).toMatchObject({ index: 1, activeCount: 1, doneCount: 1, queuedCount: 9,
      agents: expect.arrayContaining([expect.objectContaining({ id: first.id, modelTier: "worker" })]) });
    const firstStepNodes = scene.nodes.filter(node => node.item.stepIndex === 1);
    expect(firstStepNodes).toHaveLength(12);
    expect(new Set(firstStepNodes.map(node => node.x)).size).toBe(2);
    const box = scene.stepBounds.get(1)!;
    expect(box.x).toBe(Math.min(...firstStepNodes.map(node => node.x)));
    expect(firstStepNodes.every(node => node.x >= box.x && node.y >= box.y &&
      node.x + node.width <= box.x + box.width && node.y + node.height <= box.y + box.height)).toBe(true);
    expect(scene.width).toBeLessThan(1600);
    expect(main.height).toBe(156);
    expect(first.height).toBe(156);
  });

  it("lays out a 29-node step in four columns without overlaps", () => {
    const { items, dependencyEdges } = buildTopologyGraph({
      clusters: [
        cluster("main", true),
        ...Array.from({ length: 12 }, (_, i) => cluster(`prepare-${i}`, false, "main")),
        ...Array.from({ length: 29 }, (_, i) => cluster(`work-${i}`, false, "prepare-0")),
      ],
      relations: [],
      collapsedPlanIds: new Set(),
      expandedSessionIds: new Set(),
      expandedRoleKeys: new Set(),
    });
    const scene = layoutStagedTopology(items, dependencyEdges);
    const { nodes } = scene;
    const firstStep = nodes.filter(node => node.item.stepIndex === 1);
    const secondStep = nodes.filter(node => node.item.stepIndex === 2);

    expect(firstStep).toHaveLength(12);
    expect(secondStep).toHaveLength(29);
    expect(new Set(firstStep.map(node => node.x)).size).toBe(2);
    expect(new Set(secondStep.map(node => node.x)).size).toBe(4);
    expect(new Set(secondStep.map(node => node.y)).size).toBe(8);
    const firstLane = scene.stepBounds.get(1)!;
    const secondLane = scene.stepBounds.get(2)!;
    expect(secondLane.y).toBe(firstLane.y);
    expect(secondLane.x).toBeGreaterThan(firstLane.x + firstLane.width);
    for (const [i, a] of nodes.entries()) {
      for (const b of nodes.slice(i + 1)) {
        const overlaps = a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
        expect(overlaps, `${a.id} overlaps ${b.id}`).toBe(false);
      }
    }

    const viewport = { width: 840, height: 520 };
    const view = fitGraph(scene, viewport);
    expect(view.scale).toBeLessThan(0.62);
    expect(view.x + scene.width * view.scale).toBeLessThanOrEqual(viewport.width);
    expect(view.y + scene.height * view.scale).toBeLessThanOrEqual(viewport.height);
    const pointer = { x: 260, y: 240 };
    const zoomed = zoomGraphAt(view, pointer, 1.5);
    expect((pointer.x - zoomed.x) / zoomed.scale).toBeCloseTo((pointer.x - view.x) / view.scale);
    expect((pointer.y - zoomed.y) / zoomed.scale).toBeCloseTo((pointer.y - view.y) / view.scale);
  });

  it("aggregates both directions of peer and cross-plan conversations by exact topology endpoints", () => {
    const plans: CollaborationPlan[] = ["a", "b"].map(id => ({
      id, parentSessionId: "s-main",
      tasks: [{ id: "task", role: "reviewer", task: `复核 ${id}`, status: "queued" }],
    }));
    const graph = buildTopologyGraph({
      clusters: [cluster("main", true), cluster("one"), cluster("two")], plans, relations: [],
      communications: [
        { id: "same-a", from: "s-one", to: "s-two", kind: "request", edgeKind: "peer", summary: "等待验证", createdAt: "2026-12-03T04:00:00Z" },
        { id: "same-b", from: "s-two", to: "s-one", kind: "reply", edgeKind: "peer", intent: "verify", summary: "已复现", createdAt: "2026-12-03T04:01:00Z" },
        { id: "across", from: "not-loaded-a", to: "not-loaded-b", kind: "decision", edgeKind: "cross-plan-peer", crossPlan: true,
          sourcePlanId: "a", sourceTaskId: "task", targetPlanId: "b", targetTaskId: "task", intent: "conclusion",
          summary: "采用同一校验方法", createdAt: "2026-12-03T04:02:00Z" },
        { id: "parent", from: "s-main", to: "s-one", kind: "result", edgeKind: "parent-child", summary: "汇报", createdAt: "2026-12-03T04:03:00Z" },
      ],
      collapsedPlanIds: new Set(), expandedSessionIds: new Set(), expandedRoleKeys: new Set(),
    });
    expect(graph.commEdges).toHaveLength(2);
    expect(graph.commEdges).toContainEqual(expect.objectContaining({
      fromNodeId: "session-s-one", toNodeId: "session-s-two", count: 2, crossPlan: false, latestIntent: "verify",
      latestSummary: "已复现", messageIds: ["same-a", "same-b"],
    }));
    expect(graph.commEdges).toContainEqual(expect.objectContaining({
      fromNodeId: "plan-task:a:task", toNodeId: "plan-task:b:task", count: 1, crossPlan: true, messageIds: ["across"],
    }));
  });

  it("counts cancelled tasks separately and completes the remaining effective work", () => {
    for (const status of ["cancelled", "canceled", "blocked"]) {
      expect(planTaskStatusMeta(status, "research-dispatch-cancelled")).toEqual({
        tone: "cancelled", label: "已取消", shortLabel: "已取消", incomplete: false,
      });
    }
    expect(planTaskStatusMeta("blocked", "research-dispatch-registration-unconfirmed")).toEqual({
      tone: "blocked", label: "受阻 · 未完成", shortLabel: "受阻", incomplete: true,
    });
    expect(planTaskStatusMeta("failed", "research-dispatch-cancelled").tone).toBe("failed");
    const cancelledPlan: CollaborationPlan = {
      id: "cancelled", parentSessionId: "s-main", status: "blocked", error: "research-dispatch-cancelled",
      tasks: [{ id: "unused", role: "review", task: "Optional branch", status: "blocked", error: "research-dispatch-cancelled" }],
    };
    expect(summarizePlan(cancelledPlan)).toMatchObject({
      state: "ended", total: 1, ended: 1, cancelled: 1, effectiveTotal: 0,
      completed: 0, blocked: 0, failed: 0, isCancelled: true, progressPercent: 0,
    });
    const mixedPlan: CollaborationPlan = { ...cancelledPlan, id: "mixed", tasks: [
      { id: "done", role: "review", task: "Verified evidence", status: "completed" }, ...cancelledPlan.tasks,
    ] };
    expect(summarizePlan(mixedPlan)).toMatchObject({ completed: 1, cancelled: 1, effectiveTotal: 1, progressPercent: 100 });
    const aggregate = summarizePlansForScope([cancelledPlan, mixedPlan]);
    expect(aggregate).toMatchObject({
      phase: "completed", totalTasks: 3, endedTasks: 3, completedTasks: 1, cancelledTasks: 2,
      effectiveTotalTasks: 1, blockedTasks: 0, failedTasks: 0, progressPercent: 100,
    });
    expect(summarizePlansForScope([cancelledPlan]).progressPercent).toBe(0);
    const failedPlan = { ...mixedPlan, tasks: [...mixedPlan.tasks,
      { id: "failed", role: "review", task: "Missing evidence", status: "failed", error: "research-dispatch-worker-ended-without-report" },
    ] };
    expect(summarizePlan(failedPlan)).toMatchObject({ isCancelled: false, failed: 1, cancelled: 1, effectiveTotal: 2, progressPercent: 50 });
  });
  it("recognizes machine identifiers and derives plan titles from the first task sentence", () => {
    const uuid = "01A226DD-3FCD-7583-804A-BA3E3A416EEB";
    for (const id of [uuid, `session-${uuid}`, "a".repeat(24), "#01A226", "dispatch-04fade", "message-12ab"]) {
      expect(isOpaqueSessionId(id)).toBe(true);
    }
    for (const title of ["Na₄Sn₃F₁₀", "worker-1", "ba-neb", "geometry"]) {
      expect(isOpaqueSessionId(title)).toBe(false);
    }
    expect(humanPlanTitle({ id: "dispatch-04fade", tasks: [
      { id: "ba-neb", sessionId: uuid, role: "geometry", status: "running", task: "任务名：目标：Ba NEB (mp-1234)\n只写 neb/" },
    ] }, { [uuid]: uuid })).toBe("Ba NEB");
    expect(humanPlanTitle({ id: "dispatch-04fade", tasks: [] })).toBe("执行计划");
  });
  it("normalizes 3-state statuses and summarizes 1:N plans and tasks", () => {
    expect(normalizeWorkState("running")).toBe("in_progress");
    expect(normalizeWorkState("queued")).toBe("queued");
    expect(normalizeWorkState("completed")).toBe("ended");
    expect(normalizeWorkState("failed")).toBe("ended");
    expect(normalizeWorkState("blocked")).toBe("ended");
    expect(planTaskStatusMeta("blocked")).toMatchObject({ tone: "blocked", incomplete: true });

    const plans: CollaborationPlan[] = [
      {
        id: "plan-1",
        clientPlanId: "explore",
        tenureId: "t1",
        parentSessionId: "s-main",
        tasks: [
          { id: "a", role: "lit", task: "t1", status: "completed", sessionId: "s-a" },
          { id: "b", role: "experiment", task: "t2", status: "running", sessionId: "s-b" },
          { id: "c", role: "audit", task: "t3", status: "queued", waitingReason: "capacity" },
        ],
      },
      {
        id: "plan-2",
        clientPlanId: "writeup",
        tenureId: "t1",
        parentSessionId: "s-main",
        tasks: [{ id: "d", role: "writer", task: "t4", status: "completed", sessionId: "s-d" }],
      },
    ];

    expect(summarizePlan(plans[0]!).state).toBe("in_progress");
    expect(summarizePlan(plans[1]!).state).toBe("ended");

    const agg = summarizePlansForScope(plans, { tenureId: "t1", mainSessionId: "s-main" });
    expect(agg.phase).toBe("working");
    expect(agg.totalPlans).toBe(2);
    expect(agg.endedPlans).toBe(1);
    expect(agg.totalTasks).toBe(4);
    expect(agg.endedTasks).toBe(2);
    expect(agg.inProgressTasks).toBe(1);
    expect(agg.queuedTasks).toBe(1);
    expect(agg.progressPercent).toBe(50);

    const blockedPlan: CollaborationPlan = {
      id: "plan-blocked",
      clientPlanId: "three-check",
      tenureId: "t1",
      parentSessionId: "s-main",
      status: "blocked",
      tasks: [
        { id: "sn", role: "audit-sn", task: "Check Sn", status: "blocked", sessionId: "s-sn", error: "research-dispatch-unavailable" },
        { id: "sb", role: "audit-sb", task: "Check Sb", status: "completed", sessionId: "s-sb" },
        { id: "sb5", role: "audit-sb-five", task: "Check Sb5", status: "completed", sessionId: "s-sb5" },
      ],
    };
    const blockedSummary = summarizePlan(blockedPlan, "s-main");
    expect(blockedSummary.state).toBe("ended");
    expect(blockedSummary.completed).toBe(2);
    expect(blockedSummary.blocked).toBe(1);
    expect(blockedSummary.queued).toBe(0);
    expect(blockedSummary.ended).toBe(3);
    expect(blockedSummary.progressPercent).toBe(67);

    // Human-readable plan titles replace raw kebab-case slugs.
    expect(
      humanPlanTitle(
        {
          id: "dispatch-1",
          clientPlanId: "session06-three-fluorides-ppt-check",
          tasks: [
            { id: "sn", role: "audit-sn", task: "Na₄Sn₃F₁₀｜06 末版 AIMD 验收。详述", status: "blocked", sessionId: "s-sn" },
            { id: "sb", role: "audit-sb", task: "NaSbF₄｜06 末版 AIMD 验收。详述", status: "completed", sessionId: "s-sb" },
          ],
        },
        { "s-sn": "Na₄Sn₃F₁₀｜06 末版 AIMD 验收", "s-sb": "NaSbF₄｜06 末版 AIMD 验收" },
      ),
    ).toBe("06 末版 AIMD 验收（Na₄Sn₃F₁₀ 等）");
    expect(
      humanPlanTitle(
        {
          id: "dispatch-2",
          clientPlanId: "session06-sn-finish",
          tasks: [{ id: "sn-check", role: "sn-check", task: "补验", status: "completed", sessionId: "s-check" }],
        },
        { "s-check": "Na₄Sn₃F₁₀｜原始轨迹抽核补验" },
      ),
    ).toBe("Na₄Sn₃F₁₀｜原始轨迹抽核补验");
  });

  it("builds collision-free coordinates while keeping the recorded Plan and Subagent hierarchy", () => {
    const clusters = [cluster("main", true), cluster("ma1", false, "main"), cluster("ma2", false, "main")];
    const plans: CollaborationPlan[] = [
      {
        id: "plan-1",
        clientPlanId: "main-plan",
        parentSessionId: "s-main",
        tasks: [
          { id: "t1", role: "experiment", task: "Run 1", status: "running", sessionId: "s-ma1" },
          { id: "t2", role: "theory", task: "Run 2", status: "completed", sessionId: "s-ma2", dependsOn: ["t1"] },
          { id: "t3", role: "review", task: "Queued 3", status: "queued", dependsOn: ["t2"] },
        ],
      },
    ];
    const { items, dependencyEdges } = buildTopologyGraph({
      clusters,
      relations: [],
      plans,
      mainSessionId: "s-main",
      collapsedPlanIds: new Set(),
      expandedSessionIds: new Set(["session-s-ma1"]),
      expandedRoleKeys: new Set(["session-s-ma1\0worker"]),
    });
    const scene = layoutTopologyTree(items, dependencyEdges, 900, 900);
    const byId = new Map(scene.nodes.map(n => [n.id, n]));

    expect(byId.get("session-s-main")!.depth).toBe(0);
    expect(byId.get("plan:plan-1")!.depth).toBe(1);
    expect(byId.get("session-s-ma1")!.depth).toBe(2);
    expect(byId.get("session-s-ma2")!.depth).toBe(2);
    expect(byId.get("plan-task:plan-1:t3")!.depth).toBe(2);
    expect(byId.get("subagent:session-s-ma1:worker")!.depth).toBe(3);
    expect(byId.get("subagent-run:session-s-ma1:worker:sub-ma1-1")!.depth).toBe(4);
    expect(scene.edges).toHaveLength(2);

    // Zero overlaps invariant across every rendered node
    for (let i = 0; i < scene.nodes.length; i++) {
      for (let j = i + 1; j < scene.nodes.length; j++) {
        const a = scene.nodes[i]!, b = scene.nodes[j]!;
        const overlaps = a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
        expect(overlaps).toBe(false);
      }
      expect(scene.nodes[i]!.x).toBeGreaterThanOrEqual(0);
      expect(scene.nodes[i]!.y).toBeGreaterThanOrEqual(0);
      expect(scene.nodes[i]!.x + scene.nodes[i]!.width).toBeLessThanOrEqual(scene.width);
      expect(scene.nodes[i]!.y + scene.nodes[i]!.height).toBeLessThanOrEqual(scene.height);
    }
  });
});
