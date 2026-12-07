import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Icon } from "@mdi/react";
import { mdiArrowDown, mdiClose, mdiCrosshairsGps, mdiForumOutline, mdiOpenInNew } from "@mdi/js";
import type { CollaborationCommunicationItem, CollaborationRouterDecision } from "./use-research-collaboration.js";
import type { ResearchBlackboardEntry, ResearchBlackboardSnapshot, ResearchRouterDecisionLink } from "@blackbelt-technology/pi-dashboard-shared/res-workflow.js";
import { isResearchEvidencePath, replaceSessionIds, resolveAgentLabel, type AgentLabelLookups } from "./research-agent-labels.js";

export type CommFeedFilter = "all" | "requests" | "peer" | "cross-plan" | "decisions";
export type ResearchRouterDecision = CollaborationRouterDecision;

export interface DisplayCommItem {
  id: string;
  fromId: string;
  toId: string;
  fromLabel: string;
  toLabel: string;
  fromFullLabel: string;
  toFullLabel: string;
  fromRole?: string | null;
  toRole?: string | null;
  isPeer: boolean;
  crossPlan: boolean;
  intentLabel: string;
  isBroadcast: boolean;
  kind: string;
  status?: string | null;
  resolved: boolean;
  peerSettled: boolean;
  pendingRequest: boolean;
  tagLabel: string;
  tone: "amber" | "blue" | "green" | "red" | "muted";
  brief: string;
  fullSummary: string;
  evidenceNames: string[];
  evidence: string[];
  timeLabel: string;
  createdAt: string;
  highlightIds: string[];
}

function basenameOf(filePath: string): string {
  const cleaned = filePath.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = cleaned.split("/");
  return parts[parts.length - 1] || filePath;
}

/** Distill raw communication summaries into concise, human-readable text. */
export function cleanCommunicationSummary(raw: string, maxChars = 72): string {
  const headline = (raw ?? "").split(/\r?\n/).map(line => line.trim()).find(line => line && !/^(?:---+|```.*|\[(?:research_communication|research_dispatch)[^\]]*\])$/i.test(line)) ?? "";
  const normalized = headline
    // Remove leading machine receipt/protocol tags if any leaked into summary.
    .replace(/^\[(?:research_communication|research_dispatch)[^\]]*\]\s*/i, "")
    // Shorten long sha256 digests to a clean marker or omit noise.
    .replace(/\bsha256:[a-f0-9]{12,64}\b/gi, "冻结哈希")
    // Replace deep relative file paths with their readable basename.
    .replace(/(?:[A-Za-z0-9_.-]+\/){2,}([A-Za-z0-9_.-]+\.[A-Za-z0-9]+)/g, "$1")
    // Collapse whitespace and markdown noise.
    .replace(/^[#>\s-]+/, "")
    .replace(/[`*]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return "（无附加说明）";
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function formatClock(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function relativeTime(iso: string): string {
  const elapsed = Date.now() - Date.parse(iso);
  if (!Number.isFinite(elapsed) || elapsed < 0) return formatClock(iso);
  if (elapsed < 60_000) return "刚刚";
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)} 分钟前`;
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)} 小时前`;
  return `${Math.floor(elapsed / 86_400_000)} 天前`;
}

const intentLabels: Record<string, string> = {
  handoff: "接力", challenge: "质询", verify: "验证", correction: "纠偏", conclusion: "结论", question: "求助", progress: "进展",
};

const attemptErrors = {
  "circuit-open": "通道暂不可用",
  "thinking-unsupported": "通道不支持该推理模式",
  "http-error": "服务响应异常",
  "invalid-response": "响应格式无效",
  timeout: "请求超时",
  network: "网络连接失败",
};

export function shortResearchModel(model?: string | null): string {
  return model?.split("/").at(-1)?.replace(/\[\d+m\]/gi, "").trim() || "等待模型观测";
}

export function routerChannelLabel(channel: ResearchRouterDecisionLink["providerChannel"]): string {
  return { oc: "OC", sqface: "Sqface", official: "官方", "fallback-rule": "规则回退" }[channel];
}

export function routerRouteLabel(route: ResearchRouterDecisionLink["route"]): string {
  return { direct: "直接执行", subagent_fanout: "轻量批处理", subagent_parallel: "轻量批处理", research_dispatch: "多智能体队列" }[route];
}

function shortReadableLabel(label: string, other = ""): string {
  const [head, ...tail] = label.split(/[｜|：:]/);
  const commonHead = label !== other && head?.trim() === other.split(/[｜|：:]/, 1)[0]?.trim();
  const short = (commonHead && tail.join(" ").trim()) || head?.trim() || label;
  const chars = Array.from(short);
  return chars.length <= 16 ? short : `${chars.slice(0, 9).join("")}…${chars.slice(-6).join("")}`;
}

function classifyCommItem(item: CollaborationCommunicationItem): {
  tagLabel: string;
  tone: DisplayCommItem["tone"];
  pendingRequest: boolean;
} {
  if (item.kind === "request") {
    const pendingRequest = !item.resolved && !item.peerSettled;
    return {
      tagLabel: pendingRequest ? "求助 · 待回复" : "求助 · 已回复",
      tone: pendingRequest ? "amber" : "muted",
      pendingRequest,
    };
  }
  if (item.kind === "reply") {
    return { tagLabel: "回复", tone: "blue", pendingRequest: false };
  }
  if (item.kind === "decision") {
    if (item.broadcast) return { tagLabel: "全组广播", tone: "blue", pendingRequest: false };
    if (item.edgeKind === "peer") return { tagLabel: "同级对齐", tone: "blue", pendingRequest: false };
    return { tagLabel: "决策", tone: "blue", pendingRequest: false };
  }
  if (item.kind === "result") {
    if (item.status === "completed") return { tagLabel: "已完成", tone: "green", pendingRequest: false };
    if (item.status === "blocked") return { tagLabel: "受阻", tone: "red", pendingRequest: false };
    if (item.status === "failed") return { tagLabel: "失败", tone: "red", pendingRequest: false };
    return { tagLabel: "阶段交付", tone: "blue", pendingRequest: false };
  }
  return { tagLabel: "进度", tone: "muted", pendingRequest: false };
}

/** Merge broadcast fanout duplicates and build concise display rows. */
export function buildDisplayCommunications(
  items: ReadonlyArray<CollaborationCommunicationItem>,
  options: AgentLabelLookups = {},
): DisplayCommItem[] {
  const sorted = [...items].sort((a, b) => Date.parse(a.createdAt ?? "") - Date.parse(b.createdAt ?? ""));

  // Collapse identical broadcast fanout copies emitted within 3s by the same sender.
  const deduped: Array<{ item: CollaborationCommunicationItem; targetIds: string[] }> = [];
  for (const item of sorted) {
    if (item.broadcast) {
      const ts = Date.parse(item.createdAt ?? "") || 0;
      const prev = deduped.findLast(
        entry =>
          entry.item.broadcast &&
          entry.item.from === item.from &&
          entry.item.summary === item.summary &&
          Math.abs((Date.parse(entry.item.createdAt ?? "") || 0) - ts) <= 3000,
      );
      if (prev) {
        if (item.to && !prev.targetIds.includes(item.to)) prev.targetIds.push(item.to);
        continue;
      }
    }
    deduped.push({ item, targetIds: item.to ? [item.to] : [] });
  }

  return deduped.map(({ item, targetIds }) => {
    const crossPlan = item.crossPlan === true || item.edgeKind === "cross-plan-peer";
    const isPeer = item.edgeKind === "peer" || item.edgeKind === "cross-plan-peer" || (crossPlan && item.edgeKind !== "parent-child");
    const isBroadcast = item.broadcast === true;
    const context = { planId: item.targetPlanId, peer: isPeer, communication: true };
    const fromFullLabel = resolveAgentLabel(options, {
      ...context, planId: item.sourcePlanId ?? item.targetPlanId, sessionId: item.from, taskId: item.sourceTaskId, role: item.sourceRole,
    });
    const recipient = resolveAgentLabel(options, {
      ...context, sessionId: item.to, taskId: item.targetTaskId, role: item.targetRole,
    });
    const toFullLabel = isBroadcast ? "全组" : recipient;
    const fromLabel = shortReadableLabel(fromFullLabel, toFullLabel);
    const toLabel = shortReadableLabel(toFullLabel, fromFullLabel);
    const fullSummary = replaceSessionIds((item.summary ?? "").trim(), id => {
      const canonical = id.toLowerCase();
      if (canonical === item.from.toLowerCase()) return fromLabel;
      if (canonical === item.to?.toLowerCase()) return shortReadableLabel(recipient, fromFullLabel);
      return shortReadableLabel(resolveAgentLabel(options, { ...context, sessionId: canonical }));
    });
    const { tagLabel, tone, pendingRequest } = classifyCommItem(item);
    const highlightIds = [...new Set([item.from, ...targetIds].filter(Boolean))];
    return {
      id: item.id,
      fromId: item.from,
      toId: item.to,
      fromLabel,
      toLabel,
      fromFullLabel,
      toFullLabel,
      fromRole: item.sourceRole ?? options.sessionRoles?.[item.from],
      toRole: item.targetRole ?? options.sessionRoles?.[item.to],
      isPeer,
      crossPlan,
      intentLabel: intentLabels[item.intent ?? ""] ?? (item.kind === "request" ? "求助" : item.kind === "decision" || item.kind === "result" ? "结论" : item.kind === "reply" ? "接力" : "进展"),
      isBroadcast,
      kind: item.kind,
      status: item.status,
      resolved: !!item.resolved,
      peerSettled: !!item.peerSettled,
      pendingRequest,
      tagLabel,
      tone,
      brief: cleanCommunicationSummary(fullSummary, 68),
      fullSummary,
      evidenceNames: (item.evidence ?? []).map(basenameOf),
      evidence: item.evidence ?? [],
      timeLabel: formatClock(item.createdAt),
      createdAt: item.createdAt,
      highlightIds,
    };
  });
}

const tagColor: Record<DisplayCommItem["tone"], string> = {
  amber: "bg-amber-500/15 text-[var(--accent-orange)]",
  blue: "bg-sky-500/15 text-[var(--accent-blue)]",
  green: "bg-emerald-500/15 text-[var(--accent-green)]",
  red: "bg-red-500/15 text-[var(--accent-red)]",
  muted: "bg-[var(--bg-tertiary)] text-[var(--text-tertiary)]",
};

const blackboardCategories = [
  ["all", "全部", "total"],
  ["conclusion", "研究结论", "conclusion"],
  ["finding", "关键发现", "finding"],
  ["dead-end", "已证伪死路", "deadEnd"],
  ["artifact", "核心产物", "artifact"],
  ["open-question", "待解问题", "openQuestion"],
] as const;

const categoryClass: Record<ResearchBlackboardEntry["category"], string> = {
  conclusion: "text-[var(--accent-green)] bg-emerald-500/10",
  finding: "text-[var(--accent-blue)] bg-sky-500/10",
  "dead-end": "text-[var(--accent-red)] bg-red-500/10",
  artifact: "text-[var(--accent-purple-text)] bg-purple-500/10",
  "open-question": "text-[var(--accent-orange)] bg-amber-500/10",
};

function EvidenceChips({ paths, onOpen }: { paths: readonly string[]; onOpen?: (path: string) => void }) {
  const safePaths = [...new Set(paths.filter(isResearchEvidencePath))];
  if (!safePaths.length) return null;
  return <div className="research-hub-evidence flex flex-wrap gap-1">
    {safePaths.map(path => <button key={path} type="button" disabled={!onOpen} title={path}
      onClick={() => onOpen?.(path)}
      className="research-hub-evidence-chip max-w-full truncate rounded-full border border-[var(--border-primary)] bg-[var(--bg-tertiary)] px-2 py-0.5 text-[11px] text-[var(--text-primary)] disabled:text-[var(--text-secondary)]">
      {basenameOf(path)}
    </button>)}
  </div>;
}

export function ResearchRouterDecisions({ decisions, onReplayDecision }: {
  decisions: readonly ResearchRouterDecision[];
  onReplayDecision?: (decisionId: string) => void;
}) {
  if (!decisions.length) return <p className="p-3 text-xs text-[var(--text-tertiary)]">尚未记录路由决策</p>;
  return <div className="flex flex-col gap-2">
    {[...decisions].sort((a, b) => b.decidedAt.localeCompare(a.decidedAt)).map(decision => (
      <article key={decision.decisionId} data-testid="research-router-decision" data-tone="blue" className="research-comm-card bg-[var(--bg-primary)]">
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-semibold text-[var(--accent-text)]">{routerChannelLabel(decision.providerChannel)}</span>
          <span className="min-w-0 flex-1 truncate font-mono text-[var(--text-secondary)]" title={decision.routerModelObserved ?? decision.routerModelRequested ?? undefined}>
            {shortResearchModel(decision.routerModelObserved ?? decision.routerModelRequested)}
          </span>
          <span className="tabular-nums text-[var(--text-secondary)]">{decision.latencyMs}ms</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="rounded bg-[var(--bg-tertiary)] px-1.5 py-0.5 text-[var(--text-primary)]">{routerRouteLabel(decision.route)}</span>
          {decision.fallbackUsed && <span className="text-[var(--accent-orange)]">已回退</span>}
          <time dateTime={decision.decidedAt} title={decision.decidedAt} className="ml-auto text-[var(--text-tertiary)]">{relativeTime(decision.decidedAt)}</time>
        </div>
        <p className="research-hub-headline m-0 truncate text-xs font-semibold text-[var(--text-primary)]" title={decision.reason}>{decision.reason || "等待决策说明"}</p>
        {!!decision.suggestedUnits?.length && <div className="flex flex-wrap gap-1">
          {decision.suggestedUnits.map(unit => <span key={unit.id} className="rounded border border-[var(--border-primary)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)]">{unit.role}</span>)}
        </div>}
        {!!decision.attempts?.length && <details className="research-hub-detail text-[11px] text-[var(--text-secondary)]">
          <summary className="cursor-pointer py-0.5">查看尝试 ({decision.attempts.length})</summary>
          <ul className="m-0 mt-1 flex list-none flex-col gap-1 p-0">
            {decision.attempts.map((attempt, index) => <li key={`${attempt.channel}-${index}`} className="flex flex-wrap items-center gap-1.5 rounded bg-[var(--bg-tertiary)] p-1.5">
              <span className={attempt.ok ? "text-[var(--accent-green)]" : "text-[var(--accent-orange)]"}>{routerChannelLabel(attempt.channel)} · {attempt.ok ? "成功" : "回退"}</span>
              <span className="min-w-0 flex-1 truncate font-mono" title={attempt.model}>{shortResearchModel(attempt.model)}</span>
              <span>{attempt.latencyMs}ms{attempt.status ? ` · HTTP ${attempt.status}` : ""}</span>
              {attempt.error && <span className="w-full break-words text-[var(--text-tertiary)]">{attemptErrors[attempt.error] ?? "调用失败"}</span>}
            </li>)}
          </ul>
        </details>}
        {onReplayDecision && <button type="button" onClick={() => onReplayDecision(decision.decisionId)} className="research-workspace-action text-[11px]">在拓扑中回放</button>}
      </article>
    ))}
  </div>;
}

export function ResearchCommunicationFeed({
  items, blackboard, routerDecisions = [], focusRequest, focusedMessageIds, onClearPair, onReplayDecision, onOpenEvidence,
  mainSessionId, sessionTitles, taskLabels, sessionRoles, sessionTaskLabels, sessionTaskIds, planTaskLabels, planTaskRoles,
  onClose, onHighlightSessions, onLocateSession, onOpenSession,
}: AgentLabelLookups & {
  items: ReadonlyArray<CollaborationCommunicationItem>;
  blackboard?: ResearchBlackboardSnapshot | null;
  routerDecisions?: readonly ResearchRouterDecision[];
  focusRequest?: { key: number; tab: "communications" | "router" };
  focusedMessageIds?: readonly string[];
  onClearPair?: () => void;
  onReplayDecision?: (decisionId: string) => void;
  onOpenEvidence?: (path: string) => void;
  onClose: () => void;
  onHighlightSessions?: (sessionIds: string[]) => void;
  onLocateSession?: (sessionId: string) => void;
  onOpenSession?: (sessionId: string) => void;
}) {
  const hubId = useId();
  const [tab, setTab] = useState<"blackboard" | "communications" | "router">(() => blackboard?.entries.length ? "blackboard" : "communications");
  const [category, setCategory] = useState<"all" | ResearchBlackboardEntry["category"]>("all");
  const [filter, setFilter] = useState<CommFeedFilter>("all");
  const [groupPairs, setGroupPairs] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const [unseenCount, setUnseenCount] = useState(0);
  const tabChosen = useRef(false);
  const hubRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const prevCountRef = useRef(0);

  const displayItems = useMemo(() => {
    const selectedIds = focusedMessageIds === undefined ? null : new Set(focusedMessageIds);
    return buildDisplayCommunications(selectedIds ? items.filter(item => selectedIds.has(item.id)) : items, {
      mainSessionId, sessionTitles, taskLabels, sessionRoles, sessionTaskLabels, sessionTaskIds, planTaskLabels, planTaskRoles,
    });
  }, [items, focusedMessageIds, mainSessionId, sessionTitles, taskLabels, sessionRoles, sessionTaskLabels, sessionTaskIds, planTaskLabels, planTaskRoles]);

  const pendingRequestCount = displayItems.filter(item => item.pendingRequest).length;
  const peerCount = displayItems.filter(item => item.isPeer).length;
  const crossPlanCount = displayItems.filter(item => item.crossPlan).length;
  const decisionsCount = displayItems.filter(item => item.intentLabel === "结论" || item.kind === "decision").length;
  const visibleItems = displayItems.filter(item => {
    if (filter === "requests") return item.pendingRequest;
    if (filter === "peer") return item.isPeer;
    if (filter === "cross-plan") return item.crossPlan;
    if (filter === "decisions") return item.intentLabel === "结论" || item.kind === "decision";
    return true;
  });
  const threads = new Map<string, DisplayCommItem[]>();
  for (const item of visibleItems) {
    const key = groupPairs ? [...item.highlightIds].sort().join("\0") : item.id;
    const thread = threads.get(key) ?? [];
    thread.push(item);
    threads.set(key, thread);
  }
  const entries = blackboard?.entries ?? [];
  const categoryFilters = blackboardCategories.map(([key, label, countKey]) => ({
    key,
    label,
    count: blackboard?.counts?.[countKey] ?? (key === "all" ? entries.length : entries.filter(entry => entry.category === key).length),
  })).filter(({ key, count }) => key === "all" || count > 0);
  const categoryAvailable = categoryFilters.some(({ key }) => key === category);
  const visibleEntries = category === "all" ? entries : entries.filter(entry => entry.category === category);

  useEffect(() => {
    if (!categoryAvailable) setCategory("all");
  }, [categoryAvailable]);

  useEffect(() => {
    if (entries.length && !tabChosen.current) setTab("blackboard");
  }, [entries.length]);

  useEffect(() => {
    if (!focusRequest) return;
    tabChosen.current = true;
    setTab(focusRequest.tab);
    setFilter("all");
    setPinnedToBottom(false);
    const behavior = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
    hubRef.current?.scrollIntoView?.({ block: "nearest", behavior });
    scrollRef.current?.scrollTo?.({ top: 0, behavior });
    scrollRef.current?.focus({ preventScroll: true });
  }, [focusRequest?.key, focusRequest?.tab]);

  useEffect(() => {
    const el = scrollRef.current;
    const delta = visibleItems.length - prevCountRef.current;
    prevCountRef.current = visibleItems.length;
    if (!el || tab !== "communications") return;
    if (pinnedToBottom) {
      el.scrollTop = el.scrollHeight;
      setUnseenCount(0);
    } else if (delta > 0) setUnseenCount(previous => previous + delta);
  }, [visibleItems.length, pinnedToBottom, tab]);

  const renderMessage = (item: DisplayCommItem) => {
    const expanded = expandedId === item.id;
    const arrow = item.isPeer && !item.isBroadcast ? "⇄" : "→";
    return <article key={item.id} data-testid="research-comm-item" data-comm-kind={item.kind} data-tone={item.tone} data-expanded={expanded}
      onMouseEnter={() => onHighlightSessions?.(item.highlightIds)} onFocus={() => onHighlightSessions?.(item.highlightIds)}
      className="research-comm-card">
      <button type="button" aria-label={expanded ? "收起详情" : "展开详情"} aria-expanded={expanded}
        onClick={() => { setExpandedId(expanded ? null : item.id); onHighlightSessions?.(expanded ? [] : item.highlightIds); }}
        className="block w-full space-y-1.5 text-left">
        <span className="flex min-w-0 items-center gap-1 text-[11px] font-medium text-[var(--text-primary)]" title={`${item.fromFullLabel} ${arrow} ${item.toFullLabel}`}>
          <span className="min-w-0 truncate rounded bg-[var(--bg-tertiary)] px-1.5 py-0.5">{item.fromRole || item.fromLabel}</span>
          <span aria-hidden="true" className="shrink-0 text-[var(--text-tertiary)]">{arrow}</span>
          <span className="min-w-0 truncate rounded bg-[var(--bg-tertiary)] px-1.5 py-0.5">{item.isBroadcast ? "全组" : item.toRole || item.toLabel}</span>
        </span>
        {(item.fromRole || item.toRole) && <span className="block truncate text-[11px] text-[var(--text-secondary)]">{item.fromLabel} → {item.toLabel}</span>}
        <span className="flex flex-wrap items-center gap-1 text-[10.5px]">
          {item.crossPlan && <span className="rounded bg-purple-500/10 px-1.5 py-0.5 text-[var(--accent-purple-text)]">跨计划</span>}
          <span className={`rounded px-1.5 py-0.5 font-medium ${tagColor[item.tone]}`}>{item.intentLabel}</span>
          {item.tagLabel !== item.intentLabel && !(item.intentLabel === "进展" && item.tagLabel === "进度") && <span className="text-[var(--text-tertiary)]">{item.tagLabel}</span>}
          <time dateTime={item.createdAt} title={item.createdAt} className="ml-auto text-[var(--text-tertiary)]">{relativeTime(item.createdAt)}</time>
        </span>
        <span className="research-hub-headline research-hub-takeaway block truncate text-xs font-semibold text-[var(--text-primary)]" title={item.brief}>{item.brief}</span>
        <span className="block text-[11px] text-[var(--accent-text)]">{expanded ? "收起详情" : "展开详情"}</span>
      </button>
      <EvidenceChips paths={item.evidence} onOpen={onOpenEvidence} />
      {expanded && <div className="research-hub-detail space-y-2 border-t border-[var(--border-subtle)] pt-2 text-[11px]">
        <p className="m-0 whitespace-pre-wrap break-words text-[var(--text-secondary)]">{item.fullSummary}</p>
        {item.isPeer && !item.isBroadcast && (item.fromFullLabel !== item.fromLabel || item.toFullLabel !== item.toLabel) && <p className="m-0 break-words text-[var(--text-secondary)]">{item.fromFullLabel} ⇄ {item.toFullLabel}</p>}
        <p className="m-0 text-[var(--text-tertiary)]">{item.crossPlan ? "跨计划协作" : item.isPeer ? "同级协作" : "父子协作"} · {item.createdAt.replace("T", " ").replace(/\.\d+Z$|Z$/, " UTC")}</p>
        <div className="flex flex-wrap gap-1.5">
          {onLocateSession && <button type="button" onClick={() => onLocateSession(item.fromId)} className="research-fleet-mini-btn"><Icon path={mdiCrosshairsGps} size={0.48} /><span>定位</span></button>}
          {onOpenSession && <button type="button" onClick={() => onOpenSession(item.fromId)} className="research-fleet-mini-btn"><Icon path={mdiOpenInNew} size={0.48} /><span>看会话</span></button>}
        </div>
      </div>}
    </article>;
  };

  const tabs = [["blackboard", "共享结论", entries.length], ["communications", "智能体通信", displayItems.length], ["router", "路由决策", routerDecisions.length]] as const;
  return <aside ref={hubRef} data-testid="research-comm-feed" aria-label="协作通信与研究成果" className="research-comm-sidebar research-collaboration-hub" onMouseLeave={() => onHighlightSessions?.([])}>
    <div className="research-comm-header">
      <div className="flex min-w-0 items-center gap-1.5">
        <Icon path={mdiForumOutline} size={0.58} className="shrink-0 text-[var(--accent-text)]" />
        <span className="text-xs font-semibold text-[var(--text-primary)]">协作通信与研究成果</span>
        {pendingRequestCount > 0 && <span data-testid="research-comm-pending-badge" className="shrink-0 rounded-full bg-amber-500/15 px-1.5 text-[10px] text-[var(--accent-orange)]">{pendingRequestCount} 待回复</span>}
      </div>
      <button type="button" onClick={onClose} aria-label="收起通信侧边栏" className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)]"><Icon path={mdiClose} size={0.55} /></button>
    </div>
    <div role="tablist" aria-label="协作成果分类" className="research-hub-tabs">
      {tabs.map(([key, label, count], index) => <button key={key} type="button" role="tab" id={`${hubId}-${key}`} aria-label={label} aria-description={count > 0 ? `${count} 条` : undefined} aria-controls={`${hubId}-panel`} aria-selected={tab === key} tabIndex={tab === key ? 0 : -1}
        onClick={() => { tabChosen.current = true; setTab(key); }} onKeyDown={event => {
          const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
          if (!delta) return;
          event.preventDefault();
          const next = tabs[(index + delta + tabs.length) % tabs.length]![0];
          tabChosen.current = true;
          setTab(next);
          document.getElementById(`${hubId}-${next}`)?.focus();
        }} className="research-hub-tab">
        {label}<span aria-hidden="true" className="ml-1 tabular-nums">{count}</span>
      </button>)}
    </div>
    {tab === "blackboard" && <div className="research-hub-filters research-hub-category-strip" role="group" aria-label="结论分类筛选">
      {categoryFilters.map(({ key, label, count }) => <button key={key} type="button" aria-pressed={category === key} onClick={() => setCategory(key)} className={`research-comm-filter-btn ${category === key ? "active" : ""}`}>
        {label} {count}
      </button>)}
    </div>}
    {tab === "communications" && <div className="research-hub-filters space-y-2 px-2 pt-2 text-[11px]">
      <div className="flex flex-wrap gap-1" role="group" aria-label="通信筛选">
        {([["all", "全部", displayItems.length], ["peer", "同伴互聊", peerCount], ["cross-plan", "跨计划", crossPlanCount], ["decisions", "关键结论与决策", decisionsCount], ["requests", "待处理", pendingRequestCount]] as const).map(([key, label, count]) => <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)} className={`research-comm-filter-btn ${filter === key ? "active" : ""}`}>{label} {count}</button>)}
      </div>
      <label className="flex items-center gap-1.5 text-[var(--text-secondary)]"><input type="checkbox" checked={groupPairs} onChange={event => setGroupPairs(event.target.checked)} />按对话对分组</label>
      {focusedMessageIds !== undefined && <div className="flex items-center justify-between gap-2 rounded bg-[var(--accent-soft)] p-1.5 text-[var(--accent-text)]"><span>当前对话 · {displayItems.length} 条</span><button type="button" onClick={onClearPair} className="underline">查看全部对话</button></div>}
    </div>}
    <div ref={scrollRef} tabIndex={-1} id={`${hubId}-panel`} role="tabpanel" aria-labelledby={`${hubId}-${tab}`} className="research-comm-list" onScroll={() => {
      const el = scrollRef.current;
      if (!el) return;
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 40;
      setPinnedToBottom(nearBottom);
      if (nearBottom) setUnseenCount(0);
    }}>
      {tab === "blackboard" && (visibleEntries.length ? visibleEntries.map(entry => {
        const expanded = expandedId === entry.id;
        const lifecycle = entry.status === "superseded" || entry.status === "disputed" ? entry.status : "active";
        return <article key={entry.id} data-testid="research-blackboard-card" data-category={entry.category} data-lifecycle={lifecycle} data-expanded={expanded} className={`research-comm-card bg-[var(--bg-primary)] ${lifecycle === "superseded" ? "opacity-65" : ""}`}>
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className={`rounded px-1.5 py-0.5 font-medium ${categoryClass[entry.category]}`}>{blackboardCategories.find(([key]) => key === entry.category)?.[1]}</span>
            {lifecycle === "disputed" && <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-medium text-[var(--accent-orange)]">存疑</span>}
            {lifecycle === "superseded" && <span className="rounded bg-[var(--bg-tertiary)] px-1.5 py-0.5 font-medium text-[var(--text-tertiary)]">已被取代</span>}
            <span className="research-hub-author min-w-0 truncate rounded bg-[var(--bg-tertiary)] px-1.5 py-0.5 text-[var(--text-secondary)]">{entry.authorRole || "协作智能体"}</span>
            <time dateTime={entry.updatedAt} title={entry.updatedAt} className="ml-auto text-[var(--text-tertiary)]">{relativeTime(entry.updatedAt)}</time>
          </div>
          <h3 className={`research-hub-headline m-0 truncate text-xs font-semibold text-[var(--text-primary)] ${lifecycle === "superseded" ? "line-through" : ""}`} title={entry.title}>{entry.title}</h3>
          <p className={`m-0 text-xs leading-relaxed text-[var(--text-secondary)] ${expanded ? "research-hub-detail whitespace-pre-wrap break-words" : "line-clamp-2"}`}>{entry.summary}</p>
          <EvidenceChips paths={entry.evidence ?? []} onOpen={onOpenEvidence} />
          <button type="button" aria-expanded={expanded} onClick={() => setExpandedId(expanded ? null : entry.id)} className="text-[11px] text-[var(--accent-text)]">{expanded ? "收起完整内容" : "展开完整内容"}</button>
        </article>;
      }) : <p className="px-2 py-6 text-center text-xs text-[var(--text-tertiary)]">{entries.length ? "该分类暂无条目" : "研究结论与关键产物将在这里共享"}</p>)}
      {tab === "communications" && (visibleItems.length ? [...threads].map(([key, thread]) => groupPairs ? <section key={key} data-testid="research-comm-thread" className="research-hub-thread space-y-1.5 rounded-lg border border-[var(--border-primary)] p-1.5">
        <h3 className="m-0 truncate px-1 py-0.5 text-[11px] font-semibold text-[var(--text-primary)]">{thread[0]!.fromLabel} ↔ {thread[0]!.toLabel} · {thread.length} 条</h3>
        {thread.map(renderMessage)}
      </section> : renderMessage(thread[0]!)) : <p className="px-2 py-6 text-center text-xs text-[var(--text-tertiary)]">{displayItems.length ? "当前筛选下暂无通信" : "智能体开始协作后，消息会出现在这里"}</p>)}
      {tab === "router" && <ResearchRouterDecisions decisions={routerDecisions} onReplayDecision={onReplayDecision} />}
    </div>
    {tab === "communications" && !pinnedToBottom && visibleItems.length > 0 && unseenCount > 0 && <button type="button" data-testid="research-comm-jump-latest" className="research-comm-jump-latest" onClick={() => { if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight; setPinnedToBottom(true); setUnseenCount(0); }}><Icon path={mdiArrowDown} size={0.5} /><span>有 {unseenCount} 条新消息</span></button>}
  </aside>;
}
