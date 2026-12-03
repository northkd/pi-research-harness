import { useEscapeDismiss } from "@blackbelt-technology/pi-dashboard-client-utils/escape-stack";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ResearchBlackboardView } from "./ResearchBlackboardView.js";
import { ResearchCommExplorer } from "./ResearchCommExplorer.js";
import { buildDisplayCommunications } from "./ResearchCommunicationFeed.js";
import { ResearchFlowCanvas, type FlowFocusRequest } from "./ResearchFlowCanvas.js";
import { FlowAgentCard, FlowDetail, flowStatusKey, flowStatusText, type FlowHighlight } from "./ResearchFlowCards.js";
import { buildPlanLabelLookups } from "./research-agent-labels.js";
import { routerFlowNode, taskKey } from "./research-flow-data.js";
import { buildFlowPartitions, flowAgentLabel, flowAttachments, flowPeerLinks, recentFlowSubagents, type FlowAgent, type FlowEdge, type FlowPartition } from "./research-flow-graph.js";
import { FLOW_LAYOUTS, type FlowLayoutMode, type Point } from "./research-flow-layout.js";
import type { ResearchProjection } from "./research-projection.js";
import type { CollaborationSnapshot } from "./use-research-collaboration.js";
import "./research-flow-board.css";

interface Props {
  snapshot: CollaborationSnapshot;
  projection: ResearchProjection;
  objective?: string | null;
  sessionTitles: Readonly<Record<string, string>>;
  sessionCosts?: Readonly<Record<string, number>>;
  onOpenSession: (id: string) => void;
  onOpenFile?: (path: string) => void;
  onOpenTodo?: (planId: string) => void;
  onOpenQueue?: () => void;
  onRemoveSession?: (tenureId: string, sessionId: string, title: string) => void;
  highlightedPlanId?: string | null;
  stale?: boolean;
  visible?: boolean;
}

const tabs = ["topology", "blackboard", "comms"] as const;
type View = typeof tabs[number];
const layoutKey = "pi-research:topology-layout";
const noAgents: FlowAgent[] = [];
const noRecords = [] as const;
const panorama = "panorama";

function loadLayout(): FlowLayoutMode {
  try {
    const mode = localStorage.getItem(layoutKey);
    if (mode === "tb" || mode === "lanes") return mode;
  } catch { /* The layout still works when storage is unavailable. */ }
  return "lr";
}

function planChoice(partition: FlowPartition) {
  const title = partition.wave ? `${partition.wave.code} · ${partition.title}` : partition.title;
  return partition.tenure?.status === "historical" ? `历史批次 ${partition.tenure.ordinal} · ${title}` : title;
}

function PlanDropdown({ partitions, scope, selected, visible, language, onSelect, focusTask, onOpenTodo }: {
  partitions: FlowPartition[]; scope: FlowPartition[]; selected: string; visible: boolean; language: "en" | "zh";
  onSelect: (id: string) => void; focusTask: (agent: FlowAgent) => void; onOpenTodo?: Props["onOpenTodo"];
}) {
  const id = useId();
  const anchor = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const expanded = visible && open;
  const all = selected === panorama;
  const current = scope[0]!;
  const total = Math.max(0, ...partitions.map(partition => Number(partition.wave?.code.slice(4) ?? 0)));
  const label = all ? `全部轮次全景${total ? ` (Plan1${total > 1 ? `–${total}` : ""})` : ""}`
    : current.wave ? `${planChoice(current)} (${current.wave.completed}/${current.wave.effectiveTotal})`
      : current.tenure?.status === "historical" ? planChoice(current) : "选择轮次";
  const todoPlanId = scope.find(partition => partition.wave)?.wave?.plan.id;
  const tasks = scope.flatMap(partition => {
    const agents = partition.agents.filter(agent => agent.taskId);
    return agents.length ? [{ partition, agents }] : [];
  });
  useEscapeDismiss(expanded, () => { setOpen(false); trigger.current?.focus(); });
  useEffect(() => { if (!visible) setOpen(false); }, [visible]);
  useEffect(() => {
    if (!expanded) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !anchor.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [expanded]);

  function choose(next: string) {
    setOpen(false);
    onSelect(next);
    trigger.current?.focus();
  }
  return <div className="flow-plan-anchor" ref={anchor}>
    <button type="button" ref={trigger} className="flow-button flow-plan-trigger" data-testid="research-flow-plan-trigger"
      aria-expanded={expanded} aria-controls={expanded ? id : undefined} title={current.wave && !all ? current.wave.title : label}
      onClick={() => setOpen(value => !value)}>
      <span aria-hidden="true">📋</span><span className="flow-ellipsis">{label}</span><span aria-hidden="true">▾</span>
    </button>
    {expanded && <section id={id} className="flow-plan-popover" aria-label="轮次和任务">
      <h3>切换轮次</h3>
      <div className="flow-plan-options">
        <button type="button" className="flow-plan-option" aria-current={all} onClick={() => choose(panorama)}>全部轮次全景</button>
        {partitions.map(partition => <button type="button" className="flow-plan-option" aria-current={selected === partition.id} key={partition.id}
          title={partition.wave?.title} onClick={() => choose(partition.id)}>
          <span className="flow-ellipsis">{planChoice(partition)}</span>
          {partition.wave && <small aria-hidden="true">{partition.wave.completed}/{partition.wave.effectiveTotal}</small>}
        </button>)}
      </div>
      <div className="flow-checklist">
        <header><h3>任务清单</h3>
          {todoPlanId && onOpenTodo && <button type="button" className="flow-button" aria-haspopup="dialog"
            onClick={() => { setOpen(false); trigger.current?.focus(); onOpenTodo(todoPlanId); }}>完整待办</button>}
        </header>
        <ul className="flow-checklist-items" aria-label="任务清单">
          {tasks.length === 0 && <li className="flow-empty">尚未登记任务</li>}
          {tasks.map(({ partition, agents }) => agents.map((agent, index) => {
            const status = flowStatusKey[agent.tone];
            const text = flowAgentLabel(agent);
            return <li key={agent.id}>
              {all && index === 0 && <div className="flow-task-group">{planChoice(partition)}</div>}
              <button type="button" className="flow-task-option" data-status={status} title={text} aria-label={text}
                style={{ paddingInlineStart: 8 + 9 * Math.min(4, Math.max(0, (agent.code?.split(".").length ?? 2) - 2)) }}
                onClick={() => { setOpen(false); focusTask(agent); }}>
                <span className="flow-task-symbol" aria-hidden="true">{flowStatusText[status][1]}</span>
                <span className="flow-task-text flow-ellipsis">{text}</span>
                <small>{language === "en" ? status : flowStatusText[status][0]}</small>
              </button>
            </li>;
          }))}
        </ul>
      </div>
    </section>}
  </div>;
}

export function ResearchFlowBoard({ snapshot, projection, objective, sessionTitles, sessionCosts, onOpenSession,
  onOpenFile, onOpenTodo, onOpenQueue, onRemoveSession, highlightedPlanId, stale = false, visible = true }: Props) {
  const id = useId();
  const [view, setView] = useState<View>("topology");
  const [mode, setMode] = useState(loadLayout);
  const [language, setLanguage] = useState<"en" | "zh">("en");
  const [choice, setChoice] = useState<string>();
  const [selected, setSelected] = useState<string>();
  const [hovered, setHovered] = useState<string>();
  const [focusRequest, setFocusRequest] = useState<FlowFocusRequest>();
  const [collapsedChildren, setCollapsedChildren] = useState<ReadonlySet<string>>(new Set());
  const [showSubs, setShowSubs] = useState(false);
  const [subOverrides, setSubOverrides] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [showPeers, setShowPeers] = useState(true);
  const [commsFocus, setCommsFocus] = useState<string>();
  const [replay, setReplay] = useState(false);
  const { executions } = projection;
  const partitions = useMemo(() => buildFlowPartitions(snapshot, executions, sessionTitles, objective, stale), [snapshot, executions, sessionTitles, objective, stale]);
  const activePartition = partitions.find(partition => partition.id === choice) ?? partitions[0]!;
  const scope = useMemo(() => {
    if (choice !== panorama) return [activePartition];
    const registered = partitions.filter(partition => partition.wave || partition.main.sessionId);
    return registered.length ? registered : partitions;
  }, [partitions, activePartition, choice]);
  const router = useMemo<FlowAgent>(() => ({
    ...routerFlowNode(snapshot.routerState, activePartition.tenure, activePartition.wave),
    layer: 0, familyId: "router",
  }), [snapshot.routerState, activePartition.tenure, activePartition.wave]);
  const agents = useMemo(() => new Map([router, ...scope.flatMap(partition => partition.agents)].map(agent => [agent.id, agent])), [scope, router]);
  const { children, subagents } = useMemo(() => flowAttachments(scope), [scope]);
  const visibleSubagents = useMemo(() => new Map([...subagents].map(([parent, runs]) => [parent, recentFlowSubagents(runs)])), [subagents]);
  const subCount = [...subagents.values()].reduce((sum, runs) => sum + runs.length, 0);
  const subagentsOpen = (parent: string) => subOverrides.get(parent) ?? showSubs;
  const inputs = useMemo(() => {
    const shown = new Set<string>();
    return scope.map(partition => ({
      partition,
      agents: partition.agents.filter(agent => {
        const parent = agent.parentId;
        if (parent && !shown.has(parent)) return false;
        if (agent.kind === "sub" && parent) {
          if (!(subOverrides.get(parent) ?? showSubs) || !visibleSubagents.get(parent)?.includes(agent)) return false;
        } else if (parent && agent.familyId !== agent.id && collapsedChildren.has(parent)) return false;
        shown.add(agent.id);
        return true;
      }),
    }));
  }, [scope, showSubs, subOverrides, visibleSubagents, collapsedChildren]);
  const entries = snapshot.blackboard?.entries ?? noRecords;
  const agentLabels = useMemo(() => ({
    ...buildPlanLabelLookups(snapshot.plans), mainSessionId: snapshot.currentMainSessionId, sessionTitles,
  }), [snapshot.plans, snapshot.currentMainSessionId, sessionTitles]);
  const { topologySessionIds, planCodes, taskCodes } = useMemo(() => {
    const nodes = partitions.flatMap(partition => partition.agents);
    const topologySessionIds = new Set(nodes.flatMap(node => node.sessionId || []));
    const planCodes = new Map(partitions.flatMap(({ wave }) => wave ? [[wave.plan.id, wave.code] as const] : []));
    const taskCodes = new Map(nodes.flatMap(({ planId, taskId, code }) =>
      planId && taskId && code ? [[taskKey(planId, taskId), code] as const] : []));
    return { topologySessionIds, planCodes, taskCodes };
  }, [partitions]);
  const communications = useMemo(() => buildDisplayCommunications(snapshot.communications ?? noRecords, agentLabels).reverse(),
    [snapshot.communications, agentLabels]);
  const peers = useMemo(() => flowPeerLinks(scope, communications.filter(row => row.isPeer),
    snapshot.communications ?? noRecords), [scope, communications, snapshot.communications]);
  const edges = useMemo<FlowEdge[]>(() => [
    ...scope.map(({ main }): FlowEdge => ({ from: router.id, to: main.id, kind: "route" })),
    ...scope.flatMap(partition => partition.edges),
    ...(showPeers ? peers.edges : []),
  ], [scope, router.id, peers.edges, showPeers]);
  const focusId = hovered ?? selected ?? focusRequest?.id;
  const detail = visible && selected ? agents.get(selected) : undefined;
  const detailTenure = detail?.tenureId ? snapshot.tenures.find(tenure => tenure.id === detail.tenureId) : undefined;
  const detachable = detail?.sessionId && detailTenure?.sessionIds.includes(detail.sessionId)
    && !detailTenure.detachedSessionIds?.includes(detail.sessionId);
  const tabLabels = { topology: "拓扑", blackboard: `黑板 ${snapshot.blackboard?.counts?.total ?? entries.length}`, comms: `通信 ${communications.length}` };

  function switchView(next: View) {
    setView(next);
    setSelected(undefined);
    setHovered(undefined);
    setReplay(false);
    setCommsFocus(undefined);
  }

  function selectPlan(next: string) {
    setChoice(next);
    switchView("topology");
    setFocusRequest(undefined);
    setCollapsedChildren(new Set());
    setShowSubs(false);
    setSubOverrides(new Map());
  }

  useEffect(() => {
    setChoice(undefined);
    setSelected(undefined);
    setHovered(undefined);
    setFocusRequest(undefined);
    setCollapsedChildren(new Set());
    setShowSubs(false);
    setSubOverrides(new Map());
    setReplay(false);
  }, [snapshot.currentTenureId]);
  const highlighted = partitions.some(partition => partition.id === highlightedPlanId) ? highlightedPlanId : null;
  useEffect(() => { if (highlighted) selectPlan(highlighted); }, [highlighted]);
  useEffect(() => {
    if (!visible) {
      setSelected(undefined);
      setHovered(undefined);
      setReplay(false);
    }
  }, [visible]);
  useEffect(() => {
    if (!replay) return;
    const timer = window.setTimeout(() => setReplay(false), 2300);
    return () => window.clearTimeout(timer);
  }, [replay]);

  function focusTask(agent: FlowAgent, scopedAgents: ReadonlyMap<string, FlowAgent> = agents) {
    const ancestors = new Set<string>();
    for (let parent = agent.parentId; parent; parent = scopedAgents.get(parent)?.parentId) ancestors.add(parent);
    setCollapsedChildren(previous => new Set([...previous].filter(parent => !ancestors.has(parent))));
    setHovered(undefined);
    setFocusRequest({ id: agent.id });
  }

  function locateSession(sessionId: string, planId?: string, taskId?: string) {
    const candidates = [...new Set([...scope, ...partitions])].flatMap(partition => partition.agents
      .filter(agent => agent.sessionId === sessionId).map(agent => ({ partition, agent })));
    const target = candidates.find(({ agent }) => planId && taskId && agent.planId === planId && agent.taskId === taskId)
      ?? candidates.find(({ agent }) => planId && agent.planId === planId) ?? candidates[0];
    if (!target) return;
    const { partition, agent } = target;
    if (!scope.includes(partition)) setChoice(partition.id);
    switchView("topology");
    focusTask(agent, new Map(partition.agents.map(node => [node.id, node])));
  }

  function changeMode(next: FlowLayoutMode) {
    setMode(next);
    setHovered(undefined);
    setFocusRequest(undefined);
    try { localStorage.setItem(layoutKey, next); } catch { /* The active layout remains in memory. */ }
  }

  function enterSession(sessionId: string) {
    setSelected(undefined);
    onOpenSession(sessionId);
  }

  function openComms(agentId: string) {
    switchView("comms");
    setCommsFocus(agentId);
  }

  function costOf(agent: FlowAgent) {
    return agent.sessionId ? sessionCosts?.[agent.sessionId] : undefined;
  }

  function renderAgent(agent: FlowAgent, point: Point, highlight: FlowHighlight) {
    const childCount = children.get(agent.id)?.filter(child => child.familyId !== child.id).length ?? 0;
    return <FlowAgentCard key={agent.id} agent={agent} point={point} cost={costOf(agent)} language={language}
      highlight={highlight} selected={selected === agent.id} childCount={childCount} childrenOpen={!collapsedChildren.has(agent.id)}
      subagentCount={subagents.get(agent.id)?.length ?? 0} subagentsOpen={subagentsOpen(agent.id)}
      peerCount={peers.related.get(agent.id)?.length ?? 0} inspect={setSelected} onOpenSession={enterSession} onHover={setHovered}
      onToggleChildren={parent => {
        setCollapsedChildren(previous => {
          const next = new Set(previous);
          if (!next.delete(parent)) next.add(parent);
          return next;
        });
        setFocusRequest(undefined);
      }}
      onToggleSubagents={parent => setSubOverrides(previous => new Map(previous).set(parent, !(previous.get(parent) ?? showSubs)))}
      onOpenComms={openComms} />;
  }

  const detailSubs = detail ? visibleSubagents.get(detail.id) ?? noAgents : noAgents;
  return <section className="research-flow-board" data-testid="research-flow-board" data-layout={mode}>
    <div className="flow-topbar" inert={Boolean(detail)}>
      <div className="flow-tabs" role="tablist" aria-label="科研协作视图">
        {tabs.map((tab, index) => <button type="button" key={tab} id={`${id}-${tab}`} role="tab" aria-controls={`${id}-panel`}
          tabIndex={view === tab ? 0 : -1} aria-selected={view === tab} onClick={() => switchView(tab)} onKeyDown={event => {
            const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
              : event.key === "ArrowLeft" ? (index - 1 + tabs.length) % tabs.length
                : event.key === "ArrowRight" ? (index + 1) % tabs.length : undefined;
            if (next === undefined) return;
            event.preventDefault();
            switchView(tabs[next]!);
            event.currentTarget.parentElement?.querySelectorAll("button")[next]?.focus();
          }}>{tabLabels[tab]}</button>)}
      </div>
      <div className="flow-actions">
        {view === "topology" && <>
          <button type="button" className="flow-button" aria-pressed={showSubs} disabled={!subCount}
            onClick={() => { setShowSubs(!showSubs); setSubOverrides(new Map()); }}>
            {showSubs ? "隐藏" : "显示"} Subagent ({subCount})
          </button>
          <button type="button" className="flow-button" aria-pressed={showPeers} onClick={() => setShowPeers(!showPeers)}>⇄ 同级通信</button>
          <button type="button" className="flow-button" aria-pressed={replay} disabled={!scope.some(partition => partition.agents.length > 1)}
            onClick={() => setReplay(!replay)}>{replay ? "Ⅱ 暂停" : "▶ 回放"}</button>
        </>}
        {onOpenQueue && <button type="button" className="flow-button" aria-haspopup="dialog" onClick={() => onOpenQueue()}>队列管理</button>}
      </div>
    </div>
    {view === "topology" && <div className="flow-toolbar" inert={Boolean(detail)}>
      <PlanDropdown partitions={partitions} scope={scope} selected={choice === panorama ? panorama : activePartition.id}
        visible={visible} language={language} onSelect={selectPlan} focusTask={focusTask} onOpenTodo={onOpenTodo} />
      <div className="flow-layouts" role="group" aria-label="拓扑布局">
        {FLOW_LAYOUTS.map(([key, label]) => <button type="button" key={key} className="flow-button"
          aria-pressed={mode === key} onClick={() => changeMode(key)}>{label}</button>)}
      </div>
      <button type="button" className="flow-button flow-language" aria-pressed={language === "zh"} title="切换状态标签语言"
        onClick={() => setLanguage(language === "en" ? "zh" : "en")}>
        <span data-active={language === "en"}>EN</span> / <span data-active={language === "zh"}>中文</span>
      </button>
    </div>}
    <div className="flow-workspace" id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${view}`}>
      <div className="flow-workspace-content" inert={Boolean(detail)}>
        {view === "topology" && <ResearchFlowCanvas inputs={inputs} mode={mode} router={router} edges={edges}
          focusId={focusId} focusRequest={focusRequest} replay={replay && visible} visible={visible} renderAgent={renderAgent} />}
        {view === "blackboard" && <ResearchBlackboardView {...{ entries, agentLabels, planCodes, taskCodes, topologySessionIds, visible }}
          onOpenFile={onOpenFile} onOpenSession={enterSession} onLocateSession={locateSession} />}
        {view === "comms" && <ResearchCommExplorer rows={commsFocus ? peers.related.get(commsFocus) ?? noRecords : communications}
          {...{ onOpenFile, topologySessionIds }} onOpenSession={enterSession} onLocateNode={locateSession}
          clearFilter={commsFocus ? () => setCommsFocus(undefined) : undefined} />}
      </div>
      {detail && <FlowDetail agent={detail} cost={costOf(detail)} language={language} close={() => setSelected(undefined)}
        children={children.get(detail.id) ?? noAgents} subagents={detailSubs} moreHistory={(subagents.get(detail.id)?.length ?? 0) - detailSubs.length}
        entries={entries} related={peers.related.get(detail.id) ?? []} inspect={setSelected} onOpenComms={openComms}
        onOpenFile={onOpenFile && (path => { setSelected(undefined); onOpenFile(path); })} onOpenSession={enterSession}
        onRemove={detachable && onRemoveSession ? () => { setSelected(undefined); onRemoveSession(detailTenure!.id, detail.sessionId!, detail.title); } : undefined} />}
    </div>
  </section>;
}
