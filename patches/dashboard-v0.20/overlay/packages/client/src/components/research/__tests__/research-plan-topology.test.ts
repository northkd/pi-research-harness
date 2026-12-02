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
import { isOpaqueSessionId } from "../research-agent-labels.js";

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

  it("builds collision-free 4-layer coordinates across L0 Captain -> L1 Plan -> L2 Multi-Agent -> L3 Subagent -> L4 Runs", () => {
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
