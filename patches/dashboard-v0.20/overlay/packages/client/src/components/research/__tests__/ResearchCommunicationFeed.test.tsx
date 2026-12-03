import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  ResearchCommunicationFeed,
  buildDisplayCommunications,
  cleanCommunicationSummary,
} from "../ResearchCommunicationFeed.js";
import { ResearchAgentCanvas, type CanvasSessionCluster } from "../ResearchAgentCanvas.js";
import type { CollaborationCommunicationItem } from "../use-research-collaboration.js";
import type { ResearchBlackboardSnapshot, RouterDecisionRecord } from "@blackbelt-technology/pi-dashboard-shared/res-workflow.js";
import { getSummary } from "../../../lib/chat/tool-summary.js";

const sampleItems: CollaborationCommunicationItem[] = [
  {
    id: "m-1",
    from: "child-sn",
    to: "main-1",
    kind: "request",
    edgeKind: "parent-child",
    summary: "Sn 产物完成，sha256:85ff189d543c84d6d07c6bd84aef209528a18ed04706ad3a4192c5bfe5b04dbe 校验冲突，请确认 research/tasks/fluoride/na4sn3f10/REPORT.md 写入方式",
    evidence: ["research/tasks/fluoride/na4sn3f10/REPORT.md"],
    resolved: false,
    peerSettled: false,
    createdAt: "2026-11-27T08:05:00.000Z",
  },
  {
    id: "m-2",
    from: "main-1",
    to: "child-sn",
    kind: "reply",
    edgeKind: "parent-child",
    summary: "保持冻结哈希不变，直接落盘结果。",
    evidence: [],
    resolved: false,
    peerSettled: false,
    replyTo: "m-1",
    createdAt: "2026-11-27T08:05:30.000Z",
  },
  {
    id: "m-3",
    from: "child-sn",
    to: "child-sb4",
    kind: "decision",
    edgeKind: "peer",
    broadcast: true,
    summary: "统一使用 30 ps 截断窗口计算首帧返回",
    evidence: [],
    resolved: false,
    peerSettled: false,
    createdAt: "2026-11-27T08:06:00.000Z",
  },
  {
    id: "m-4",
    from: "child-sn",
    to: "child-sb18",
    kind: "decision",
    edgeKind: "peer",
    broadcast: true,
    summary: "统一使用 30 ps 截断窗口计算首帧返回",
    evidence: [],
    resolved: false,
    peerSettled: false,
    createdAt: "2026-11-27T08:06:01.000Z",
  },
];

describe("ResearchCommunicationFeed", () => {
  const sender = "01a226dd-3fcd-7583-804a-ba3e3a416eeb";
  const receiver = "01a226db-18fd-704e-8621-a44a351fc53d";
  const peer = { ...sampleItems[0]!, from: sender, to: receiver, edgeKind: "peer",
    targetPlanId: "plan-b", sourceTaskId: "ba-neb", targetTaskId: "ba-static",
    summary: `等待 ${receiver} 完成，核对 Na₄Sn₃F₁₀ 的 NEB_05.dat。` };

  it("resolves both UUID endpoints by plan, then session, and expands their full names", () => {
    const label = "Ba 分支 NEB 端点及5图生成与验证";
    const options = {
      sessionTitles: { [sender]: sender, [receiver]: "#01a226" },
      planTaskLabels: { "plan-b:ba-neb": label },
      sessionTaskLabels: { [sender]: "旧步骤", [receiver]: "静态输入" },
      taskLabels: { "ba-neb": "另一计划", "ba-static": "另一任务" },
    };
    const [row] = buildDisplayCommunications([peer], options);
    expect(row).toMatchObject({ fromFullLabel: label, toLabel: "静态输入", fromId: sender, toId: receiver });
    expect(row!.fromLabel).not.toBe(label);
    expect(row!.brief).toContain("等待 静态输入 完成");
    expect(row!.brief).toContain("NEB_05.dat");
    render(<ResearchCommunicationFeed items={[peer]} {...options} onClose={vi.fn()} />);
    fireEvent.click(screen.getByTitle(`${label} ⇄ 静态输入`));
    expect(screen.getByText(`${label} ⇄ 静态输入`)).toBeTruthy();
    expect(screen.getByTestId("research-comm-item").textContent).not.toContain("01a226");
  });

  it("uses roles and safe defaults when old peer messages have no titles or headlines", () => {
    expect(buildDisplayCommunications([{ ...peer, sourceRole: "geometry", targetRole: "inputs" }])[0])
      .toMatchObject({ fromFullLabel: expect.stringContaining("geometry"), toFullLabel: expect.stringContaining("inputs") });
    expect(buildDisplayCommunications([{ ...peer, sourceTaskId: null, targetTaskId: null }])[0])
      .toMatchObject({ fromLabel: "同级 Agent", toLabel: "同级 Agent" });
    expect(buildDisplayCommunications([{ ...peer, targetPlanId: null }])[0])
      .toMatchObject({ fromLabel: "ba-neb", toLabel: "ba-static" });
  });

  it("keeps sibling suffixes distinct and replaces other UUIDs mentioned in the message", () => {
    const main = "01a11111-0000-0000-0000-000000000000";
    const unknown = "01a22222-0000-0000-0000-000000000000";
    const [row] = buildDisplayCommunications([{ ...peer, summary: `${receiver.toUpperCase()} 向 ${main} 转达 ${unknown} 的结果` }], {
      mainSessionId: main, sessionTitles: { [sender]: "Ba 分支｜端点验证", [receiver]: "Ba 分支｜静态输入" },
    });
    expect(row).toMatchObject({ fromLabel: "端点验证", toLabel: "静态输入", fullSummary: "静态输入 向 主 Agent 转达 同级 Agent 的结果" });
  });

  it("resolves bare hex session references while preserving artifact filenames", () => {
    const hex = "abcd".repeat(8);
    const [row] = buildDisplayCommunications([{ ...peer, from: hex, summary: `${hex} 上传 ${hex}.dat` }]);
    expect(row).toMatchObject({ fullSummary: `ba-neb 上传 ${hex}.dat`, brief: `ba-neb 上传 ${hex}.dat` });
  });

  it("summarizes tool recipients and embedded UUIDs in ChatView", () => {
    for (const [to, label] of [["parent", "父 Agent"], ["peers", "全组同级"], [receiver, "协作 Agent"], ["ba-neb", "ba-neb"]]) {
      const summary = getSummary("research_communication", { to, summary: `等待 ${sender} 完成` });
      expect(summary).toContain(label);
      expect(summary).toContain("等待");
      expect(summary).not.toContain("01a226");
    }
  });

  it("cleans hashes and deep file paths into concise human-readable summaries", () => {
    const cleaned = cleanCommunicationSummary(sampleItems[0]!.summary, 64);
    expect(cleaned).not.toContain("85ff189d543c84d6");
    expect(cleaned).not.toContain("research/tasks/fluoride/na4sn3f10/");
    expect(cleaned).toContain("REPORT.md");
    expect(Array.from(cleaned).length).toBeLessThanOrEqual(64);
  });

  it("deduplicates simultaneous peer broadcasts into a single 全组 card and maps human titles", () => {
    const rows = buildDisplayCommunications(sampleItems, {
      mainSessionId: "main-1",
      sessionTitles: {
        "main-1": "08-氟化物msd迁移分析",
        "child-sn": "Na₄Sn₃F₁₀｜逐离子返回与配位补核",
        "child-sb4": "NaSbF₄｜元素运动",
      },
    });
    expect(rows).toHaveLength(3);
    expect(rows[0]!.fromLabel).toBe("Na₄Sn₃F₁₀");
    expect(rows[0]!.toLabel).toBe("主 Agent");
    expect(rows[0]!.tagLabel).toBe("求助 · 待回复");
    expect(rows[2]!.toLabel).toBe("全组");
    expect(rows[2]!.tagLabel).toBe("全组广播");
    expect(rows[2]!.highlightIds).toEqual(["child-sn", "child-sb4", "child-sb18"]);
  });

  it("filters between 全部 / 求助 / 同级 and expands evidence + locate/open actions on click", () => {
    const onHighlight = vi.fn();
    const onLocate = vi.fn();
    const onOpen = vi.fn();
    render(
      <ResearchCommunicationFeed
        items={sampleItems}
        mainSessionId="main-1"
        sessionTitles={{ "child-sn": "Na₄Sn₃F₁₀｜分析" }}
        onClose={vi.fn()}
        onHighlightSessions={onHighlight}
        onLocateSession={onLocate}
        onOpenSession={onOpen}
      />,
    );

    expect(screen.getByTestId("research-comm-pending-badge").textContent).toContain("1 待回复");
    expect(screen.getAllByTestId("research-comm-item")).toHaveLength(3);
    expect(screen.getByRole("tab", { name: "智能体通信" }).textContent).toBe("智能体通信3");

    fireEvent.click(screen.getByRole("button", { name: /同伴互聊/ }));
    expect(screen.getAllByTestId("research-comm-item")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: /^全部/ }));
    const firstCardBtn = screen.getAllByTestId("research-comm-item")[0]!.querySelector("button")!;
    fireEvent.click(firstCardBtn);
    expect(screen.getByRole("button", { name: /REPORT\.md/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /定位/ }));
    expect(onLocate).toHaveBeenCalledWith("child-sn");

    fireEvent.click(screen.getByRole("button", { name: /看会话/ }));
    expect(onOpen).toHaveBeenCalledWith("child-sn");
  });

  it("opens shared conclusions first, counts categories, expands content and opens evidence", () => {
    const blackboard: ResearchBlackboardSnapshot = {
      entries: [
        { id: "b1", category: "conclusion", title: "迁移通道已经确认", summary: "首个结论。\n进一步说明迁移机制。", evidence: ["research/REPORT.md"], tags: ["迁移"], authorSessionId: "child-sn", authorRole: "结构分析", source: "explicit", createdAt: "2026-12-03T08:00:00Z", updatedAt: "2026-12-03T08:00:00Z" },
        { id: "b2", category: "dead-end", title: "旧阈值无法区分回跳", summary: "已用原始轨迹证伪。", evidence: [], tags: [], authorSessionId: "child-sb4", authorRole: "复核", source: "report", createdAt: "2026-12-03T08:01:00Z", updatedAt: "2026-12-03T08:01:00Z" },
      ],
      counts: { total: 2, conclusion: 1, finding: 0, deadEnd: 1, artifact: 0, openQuestion: 0 }, updatedAt: "2026-12-03T08:01:00Z",
    };
    const onOpenEvidence = vi.fn();
    const view = render(<ResearchCommunicationFeed items={sampleItems} blackboard={blackboard} onOpenEvidence={onOpenEvidence} onClose={vi.fn()} />);
    const tabs = screen.getByRole("tablist", { name: "协作成果分类" });
    expect(within(tabs).getByRole("tab", { name: "共享结论" }).getAttribute("aria-selected")).toBe("true");
    expect(within(tabs).getByRole("tab", { name: "共享结论" }).textContent).toBe("共享结论2");
    const filters = screen.getByRole("group", { name: "结论分类筛选" });
    expect(within(filters).getAllByRole("button").map(button => button.textContent)).toEqual(["全部 2", "研究结论 1", "已证伪死路 1"]);
    expect(screen.getAllByTestId("research-blackboard-card")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: /已证伪死路 1/ }));
    expect(screen.getAllByTestId("research-blackboard-card")).toHaveLength(1);
    expect(screen.getByText("旧阈值无法区分回跳")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /研究结论 1/ }));
    fireEvent.click(screen.getByRole("button", { name: "展开完整内容" }));
    expect(screen.getByRole("button", { name: "收起完整内容" }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: /REPORT.md/ }));
    expect(onOpenEvidence).toHaveBeenCalledWith("research/REPORT.md");
    fireEvent.click(screen.getByRole("button", { name: "收起完整内容" }));
    expect(screen.getByRole("button", { name: "展开完整内容" }).getAttribute("aria-expanded")).toBe("false");
    view.rerender(<ResearchCommunicationFeed items={sampleItems} blackboard={{
      ...blackboard,
      entries: [blackboard.entries[1]!],
      counts: { ...blackboard.counts, total: 1, conclusion: 0 },
    }} onOpenEvidence={onOpenEvidence} onClose={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "研究结论 0" })).toBeNull();
    expect(screen.getByRole("button", { name: "全部 1" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("旧阈值无法区分回跳")).toBeTruthy();
  });

  it("builds category filters from entries when counts are absent and keeps empty boards scannable", () => {
    const entry = {
      id: "finding", category: "finding", title: "已找到稳定迁移路径", summary: "重复轨迹给出一致结果。", evidence: [], tags: [],
      authorSessionId: "child-sn", authorRole: "结构分析", source: "explicit", createdAt: "2026-12-03T08:00:00Z", updatedAt: "2026-12-03T08:00:00Z",
    } satisfies ResearchBlackboardSnapshot["entries"][number];
    const view = render(<ResearchCommunicationFeed items={[]} blackboard={{ entries: [entry] } as ResearchBlackboardSnapshot} onClose={vi.fn()} />);
    expect(within(screen.getByRole("group", { name: "结论分类筛选" })).getAllByRole("button").map(button => button.textContent)).toEqual(["全部 1", "关键发现 1"]);
    view.rerender(<ResearchCommunicationFeed items={[]} blackboard={{ entries: [] } as unknown as ResearchBlackboardSnapshot} onClose={vi.fn()} />);
    expect(within(screen.getByRole("group", { name: "结论分类筛选" })).getAllByRole("button").map(button => button.textContent)).toEqual(["全部 0"]);
  });

  it("concentrates cross-plan messages and groups the same pair in both directions", () => {
    const rows: CollaborationCommunicationItem[] = [
      { ...sampleItems[0]!, id: "pair-a", from: "a", to: "b", sourceRole: "分析", targetRole: "复核", edgeKind: "cross-plan-peer", crossPlan: true, intent: "verify", summary: "# 已核对迁移通道\n\n详细内容应在展开后显示。" },
      { ...sampleItems[1]!, id: "pair-b", from: "b", to: "a", sourceRole: "复核", targetRole: "分析", edgeKind: "cross-plan-peer", crossPlan: true, intent: "conclusion" },
      { ...sampleItems[2]!, id: "other", broadcast: false, from: "a", to: "c", intent: "progress" },
    ];
    render(<ResearchCommunicationFeed items={rows} onClose={vi.fn()} />);
    expect(screen.getByText("已核对迁移通道")).toBeTruthy();
    expect(screen.queryByText("详细内容应在展开后显示。")).toBeNull();
    expect(screen.getByText("验证")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^跨计划/ }));
    expect(screen.getAllByTestId("research-comm-item")).toHaveLength(2);
    fireEvent.click(screen.getByRole("checkbox", { name: "按对话对分组" }));
    expect(screen.getAllByTestId("research-comm-thread")).toHaveLength(1);
    fireEvent.click(screen.getAllByRole("button", { name: /展开详情/ })[0]!);
    expect(screen.getByText(/详细内容应在展开后显示/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /收起详情/ }));
    expect(screen.queryByText(/详细内容应在展开后显示/)).toBeNull();
  });

  it("shows router attempts and replays the selected decision", () => {
    const decision = {
      decisionId: "d1", decidedAt: "2026-12-03T08:00:00Z", routerModelObserved: "cliproxy/sqface-deepseek-flash[1m]", providerChannel: "sqface", route: "research_dispatch", topology: "staged_handoff", reason: "先核对证据，再执行实验", fallbackUsed: true, latencyMs: 580,
      attempts: [{ model: "OC-deepseek-v4.1-flash", channel: "oc", ok: false, status: 503, latencyMs: 120, error: "http-error" }, { model: "sqface-deepseek-flash", channel: "sqface", ok: true, status: 200, latencyMs: 460 }],
      suggestedUnits: [{ id: "unit1", role: "证据复核", channel: "multi_agent", stage: "3-review", tier: "intelligence", dependsOn: [], goalHint: "检查结论" }],
    } satisfies Partial<RouterDecisionRecord>;
    const onReplayDecision = vi.fn();
    render(<ResearchCommunicationFeed items={[]} routerDecisions={[decision]} onReplayDecision={onReplayDecision} onClose={vi.fn()} focusRequest={{ key: 1, tab: "router" }} />);
    expect(screen.getByRole("tab", { name: /路由决策/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("Sqface")).toBeTruthy();
    expect(screen.getByText("580ms")).toBeTruthy();
    expect(screen.getByText("多智能体队列")).toBeTruthy();
    expect(screen.getByText("证据复核")).toBeTruthy();
    fireEvent.click(screen.getByText(/查看尝试/));
    expect(screen.getByText(/503/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "在拓扑中回放" }));
    expect(onReplayDecision).toHaveBeenCalledWith("d1");
  });

  it("opens and filters the exact communication pair on an external focus request", () => {
    const onClearPair = vi.fn();
    const view = render(<ResearchCommunicationFeed items={sampleItems} onClose={vi.fn()} />);
    view.rerender(<ResearchCommunicationFeed items={sampleItems} onClose={vi.fn()} focusedMessageIds={["m-1", "m-2"]} focusRequest={{ key: 1, tab: "communications" }} onClearPair={onClearPair} />);
    expect(screen.getAllByTestId("research-comm-item")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "查看全部对话" }));
    expect(onClearPair).toHaveBeenCalledOnce();
  });

  it("keeps unsafe evidence paths out of preview actions", () => {
    const onOpenEvidence = vi.fn();
    render(<ResearchCommunicationFeed items={[{
      ...sampleItems[0]!, evidence: ["../secret.txt", "/etc/passwd", "https://example.com/report.md", "research/safe.md"],
    }]} onOpenEvidence={onOpenEvidence} onClose={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "secret.txt" })).toBeNull();
    expect(screen.queryByRole("button", { name: "passwd" })).toBeNull();
    expect(screen.queryByRole("button", { name: "report.md" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "safe.md" }));
    expect(onOpenEvidence).toHaveBeenCalledWith("research/safe.md");
  });

  it("auto-expands in ResearchAgentCanvas when communications exist and stays collapsed when empty", () => {
    const clusters: CanvasSessionCluster[] = [
      {
        sessionExec: { id: "s-main", sessionId: "main-1", kind: "pi-session", status: "active", source: "workflow-record", evidence: [] },
        title: "主会话",
        roleObj: { name: "主 Agent", skills: [] },
        isCaptain: true,
        childSubs: [],
        childRoleGroups: [],
      },
      {
        sessionExec: { id: "s-sn", sessionId: "child-sn", kind: "pi-session", status: "active", source: "workflow-record", evidence: [] },
        title: "Na₄Sn₃F₁₀｜分析",
        roleObj: { name: "trajectory", skills: [] },
        isCaptain: false,
        childSubs: [],
        childRoleGroups: [],
      },
    ];

    const emptyView = render(
      <ResearchAgentCanvas
        clusters={clusters}
        communications={[]}
        mainSessionId="main-1"
        stale={false}
        onAgent={vi.fn()}
        statusLabel={s => s}
        roleLabel={r => r}
      />,
    );
    expect(screen.queryByTestId("research-comm-feed")).toBeNull();
    emptyView.unmount();

    render(
      <ResearchAgentCanvas
        clusters={clusters}
        communications={sampleItems}
        mainSessionId="main-1"
        stale={false}
        onAgent={vi.fn()}
        statusLabel={s => s}
        roleLabel={r => r}
      />,
    );
    expect(screen.getByTestId("research-comm-feed")).toBeTruthy();

    // Collapsing hides the sidebar; clicking the header toggle brings it back.
    fireEvent.click(screen.getByTestId("research-toggle-comm-feed"));
    expect(screen.queryByTestId("research-comm-feed")).toBeNull();
    fireEvent.click(screen.getByTestId("research-toggle-comm-feed"));
    expect(screen.getByTestId("research-comm-feed")).toBeTruthy();
  });
});
