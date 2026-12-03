import type { ResearchBlackboardEntry } from "@blackbelt-technology/pi-dashboard-shared/res-workflow.js";
import { useEscapeDismiss } from "@blackbelt-technology/pi-dashboard-client-utils/escape-stack";
import { useFocusTrap } from "@blackbelt-technology/pi-dashboard-client-utils/useFocusTrap";
import { useId, useRef } from "react";
import { ResearchRouterDecisions, shortResearchModel, type DisplayCommItem } from "./ResearchCommunicationFeed.js";
import { FlowEvidence } from "./ResearchFlowPanels.js";
import { isResearchEvidencePath, modelTierLabel, readableLabel } from "./research-agent-labels.js";
import { blackboardForNode, type FlowNode } from "./research-flow-data.js";
import { flowAgentLabel, type FlowAgent } from "./research-flow-graph.js";
import type { Point } from "./research-flow-layout.js";

const typeLabels = { main: "Main", router: "Observer", multi: "Multi-Agent", sub: "Subagent" };
export const flowStatusKey = {
  in_progress: "running", queued: "pending", idle: "pending", completed: "done", blocked: "blocked", failed: "failed", cancelled: "cancelled",
} as const;
export const flowStatusText = {
  running: ["运行中", "●"], pending: ["等待", "○"], done: ["完成", "✓"],
  blocked: ["受阻", "!"], failed: ["失败", "×"], cancelled: ["已取消", "−"],
} as const;

type StatusLanguage = "en" | "zh";
type OpenFile = (path: string) => void;
type OpenSession = (id: string) => void;
export type FlowHighlight = "lit" | "dim" | undefined;

function costLabel(cost?: number) {
  return cost != null && Number.isFinite(cost) ? `¥${cost.toFixed(2)}` : "—";
}

function StatusBadge({ agent, language }: { agent: FlowNode; language: StatusLanguage }) {
  const status = flowStatusKey[agent.tone];
  return <span className="flow-status" data-status={status} title={agent.status}>{language === "en" ? status : flowStatusText[status][0]}</span>;
}

function TypeTag({ kind }: { kind: FlowNode["kind"] }) {
  return <span className="flow-type" data-kind={kind}>{typeLabels[kind]}</span>;
}

export function FlowAgentCard({ agent, point, cost, language, highlight, selected, childCount, childrenOpen,
  subagentCount, subagentsOpen, peerCount, inspect, onOpenSession, onToggleChildren, onToggleSubagents, onOpenComms, onHover }: {
  agent: FlowAgent; point: Point; cost?: number; language: StatusLanguage; highlight: FlowHighlight; selected: boolean;
  childCount: number; childrenOpen: boolean; subagentCount: number; subagentsOpen: boolean; peerCount: number;
  inspect: (id: string) => void; onOpenSession: OpenSession; onToggleChildren: (id: string) => void;
  onToggleSubagents: (id: string) => void; onOpenComms: (id: string) => void; onHover: (id: string | undefined) => void;
}) {
  const { id, kind, code, title, sessionId } = agent;
  const model = agent.model || agent.requestedModel;
  const fullTitle = flowAgentLabel(agent);
  return <article className="flow-card" data-kind={kind} data-status={flowStatusKey[agent.tone]} data-flow-node={id}
    data-flow-main={kind === "main" || undefined} data-flow-router={kind === "router" || undefined}
    data-highlight={highlight} data-selected={selected || undefined} style={{ left: point.x, top: point.y }}
    onMouseEnter={() => onHover(id)} onMouseLeave={() => onHover(undefined)}
    onFocus={() => onHover(id)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) onHover(undefined); }}>
    <div className="flow-card-line">
      <span className="flow-dot" aria-hidden="true" />
      <button type="button" className="flow-card-title flow-ellipsis" aria-haspopup="dialog" title={fullTitle} onClick={() => inspect(id)}>
        {code && <><b>{code}</b> · </>}{title}
      </button>
      {sessionId && <button type="button" className="flow-quick" title="进入会话 ↗" aria-label="进入会话 ↗" onClick={() => onOpenSession(sessionId)}>↗</button>}
    </div>
    <div className="flow-card-line">
      <span className="flow-role flow-ellipsis" title={agent.role}>{agent.role}</span>
      <StatusBadge agent={agent} language={language} />
    </div>
    <div className="flow-card-line">
      <span className="flow-model flow-ellipsis" title={model ?? undefined}>{model ? shortResearchModel(model) : "—"}</span>
      <span className="flow-cost">{costLabel(cost)}</span>
    </div>
    <div className="flow-card-line">
      <TypeTag kind={kind} />
      <div className="flow-attached-controls">
        {childCount > 0 && <button type="button" className="flow-attached" aria-expanded={childrenOpen} onClick={() => onToggleChildren(id)}>+{childCount} 下级</button>}
        {subagentCount > 0 && <button type="button" className="flow-attached" aria-expanded={subagentsOpen} onClick={() => onToggleSubagents(id)}>subagent ×{subagentCount}</button>}
        {peerCount > 0 && <button type="button" className="flow-attached flow-peer-label" title="查看同级通信" onClick={() => onOpenComms(id)}>⇄{peerCount}</button>}
      </div>
    </div>
  </article>;
}

function DetailChildren({ agents, inspect }: { agents: FlowAgent[]; inspect: (id: string) => void }) {
  return <ul className="flow-detail-children">{agents.map(agent => <li key={agent.id}>
    <button type="button" className="flow-detail-link" data-status={flowStatusKey[agent.tone]} onClick={() => inspect(agent.id)}>
      <span className="flow-dot" aria-hidden="true" />{flowAgentLabel(agent)}
    </button>
  </li>)}</ul>;
}

export function FlowDetail({ agent, cost, language, close, children, subagents, moreHistory, entries, related,
  inspect, onOpenComms, onOpenFile, onOpenSession, onRemove }: {
  agent: FlowAgent; cost?: number; language: StatusLanguage; close: () => void; children: FlowAgent[];
  subagents: FlowAgent[]; moreHistory: number; entries: readonly ResearchBlackboardEntry[]; related: DisplayCommItem[];
  inspect: (id: string) => void; onOpenComms: (id: string) => void; onOpenFile?: OpenFile; onOpenSession: OpenSession; onRemove?: () => void;
}) {
  const titleId = useId();
  const ref = useRef<HTMLElement>(null);
  useFocusTrap(ref, true);
  useEscapeDismiss(true, close);
  const { id, sessionId, model, requestedModel, planId, taskId } = agent;
  const records = blackboardForNode(agent, entries);
  const conclusion = readableLabel(records.find(entry => entry.category === "conclusion")?.summary);
  const files = [...(agent.evidence ?? []), ...records.flatMap(entry => entry.evidence ?? [])].filter(isResearchEvidencePath);
  return <>
    <button type="button" className="flow-detail-scrim" tabIndex={-1} aria-label="关闭节点详情背景" onClick={close} />
    <aside className="flow-detail" ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
      <header className="flow-detail-header">
        <span>Agent 详情</span>
        <button type="button" className="flow-button" aria-label="关闭节点详情" onClick={close}>✕</button>
      </header>
      <div className="flow-detail-body">
        <div className="flow-detail-tags">
          {agent.code && <span className="flow-plan-code" title="完整 Plan ID">{agent.code}</span>}
          <StatusBadge agent={agent} language={language} />
          <TypeTag kind={agent.kind} />
        </div>
        <h2 id={titleId}>{agent.title}</h2>
        <p>{agent.role}{agent.sessionName && agent.sessionName !== agent.title && agent.kind !== "main" ? ` · ${agent.sessionName}` : ""}</p>
        <section><h3>核心产出与结论</h3><p>{agent.summary}</p>
          {conclusion && conclusion !== agent.summary && <p>{conclusion}</p>}
        </section>
        {files.length > 0 && <section><h3>证据文件</h3><FlowEvidence paths={files} onOpen={onOpenFile} /></section>}
        {agent.detail?.trim() && <section><h3>任务范围说明</h3><p>{agent.detail}</p></section>}
        {agent.routerDecision && <ResearchRouterDecisions decisions={[agent.routerDecision]} />}
        {children.length > 0 && <section><h3>下级协作者 · {children.length}</h3><DetailChildren agents={children} inspect={inspect} /></section>}
        {subagents.length > 0 && <section>
          <h3>Subagent · {subagents.length + moreHistory}</h3><DetailChildren agents={subagents} inspect={inspect} />
          {moreHistory > 0 && <p>+{moreHistory} 更多历史</p>}
        </section>}
        {related.length > 0 && <section>
          <h3>同级通信 · {related.length}</h3>
          {related.slice(0, 3).map(row => <button type="button" className="flow-detail-link" onClick={() => onOpenComms(id)} key={row.id}>
            <span className="flow-peer-label" aria-hidden="true">⇄</span><span><strong>{row.fromLabel} ⇄ {row.toLabel}</strong><br />{row.brief}</span>
          </button>)}
          {related.length > 3 && <button type="button" className="flow-detail-link" onClick={() => onOpenComms(id)}>查看全部同级通信</button>}
        </section>}
        <section><h3>模型与会话</h3><dl className="flow-metadata">
          <dt>运行模型</dt><dd>{model || "—"}</dd>
          {requestedModel && requestedModel !== model && <><dt>请求模型</dt><dd>{requestedModel}</dd></>}
          {agent.tier && <><dt>模型档位</dt><dd>{modelTierLabel[agent.tier]}</dd></>}
          <dt>会话花费</dt><dd>{costLabel(cost)}</dd>
          <dt>会话 ID</dt><dd>{sessionId ?? "—"}</dd>
          {planId && <><dt>计划记录</dt><dd>{planId}</dd></>}
          {taskId && <><dt>任务记录</dt><dd>{taskId}</dd></>}
        </dl></section>
      </div>
      {(sessionId || onRemove) && <footer className="flow-detail-footer">
        {sessionId && <button type="button" className="flow-button flow-primary" onClick={() => onOpenSession(sessionId)}>进入会话 ↗</button>}
        {onRemove && <button type="button" className="flow-button flow-detach" onClick={onRemove}>解除协作关联</button>}
      </footer>}
    </aside>
  </>;
}
