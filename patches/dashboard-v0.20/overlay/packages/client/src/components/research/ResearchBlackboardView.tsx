import { mdiClose } from "@mdi/js";
import { Icon } from "@mdi/react";
import { useEscapeDismiss } from "@blackbelt-technology/pi-dashboard-client-utils/escape-stack";
import { useFocusTrap } from "@blackbelt-technology/pi-dashboard-client-utils/useFocusTrap";
import type { ResearchBlackboardEntry } from "@blackbelt-technology/pi-dashboard-shared/res-workflow.js";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { FlowBadge, FlowEvidence, FlowFilterPill, FlowSearch, FlowTime, flowEvidencePaths } from "./ResearchFlowPanels.js";
import { readableLabel, researchBlackboardTitle, researchRoleLabel, resolveAgentLabel, type AgentLabelLookups } from "./research-agent-labels.js";
import { taskKey } from "./research-flow-data.js";

type Category = ResearchBlackboardEntry["category"];
const categories = ["conclusion", "finding", "open-question", "artifact", "dead-end"] as const;
const categoryMeta = {
  conclusion: { label: "研究结论", tone: "green" },
  finding: { label: "关键发现", tone: "blue" },
  "open-question": { label: "待解决问题", tone: "amber" },
  artifact: { label: "研究产物", tone: "violet" },
  "dead-end": { label: "已排除方向", tone: "red" },
} satisfies Record<Category, { label: string; tone: string }>;
const sourceLabels = { explicit: "显式记录", report: "研究报告", decision: "研究决策", communication: "协作通信" };
const viewModes = [["board", "分组看板"], ["table", "紧凑表格"]] as const;
const noLabels: AgentLabelLookups = {};

interface Props {
  entries: readonly ResearchBlackboardEntry[];
  agentLabels?: AgentLabelLookups;
  planCodes?: ReadonlyMap<string, string>;
  taskCodes?: ReadonlyMap<string, string>;
  topologySessionIds?: ReadonlySet<string>;
  onOpenFile?: (path: string) => void;
  onOpenSession?: (sessionId: string) => void;
  onLocateSession?: (sessionId: string, planId?: string, taskId?: string) => void;
  visible?: boolean;
}

interface RecordView {
  entry: ResearchBlackboardEntry;
  title: string;
  preview: string;
  agent: string;
  role: string;
  plan: string;
  task: string;
  author: string;
  updatedAt: string;
  evidence: string[];
}

function CategoryBadge({ category }: { category: Category }) {
  const { label, tone } = categoryMeta[category];
  return <FlowBadge tone={tone}><span className="flow-semantic-dot" aria-hidden="true" />{label}</FlowBadge>;
}

function Tags({ tags }: { tags: readonly string[] }) {
  return tags.length > 0 && <ul className="flow-blackboard-tags" aria-label="标签">
    {tags.map((tag, index) => <li key={`${index}-${tag}`}>{tag}</li>)}
  </ul>;
}

function RecordTitle({ record, onRead }: { record: RecordView; onRead: () => void }) {
  return <button type="button" className="flow-blackboard-read" title={record.title} aria-haspopup="dialog" onClick={event => {
    event.currentTarget.focus({ preventScroll: true });
    onRead();
  }}>{record.title}</button>;
}

function KnowledgeCard({ record, onRead, onOpenFile, onOpenSession }: {
  record: RecordView; onRead: () => void;
} & Pick<Props, "onOpenFile" | "onOpenSession">) {
  const { category, authorSessionId, tags } = record.entry;
  return <article className="flow-knowledge-card" data-tone={categoryMeta[category].tone}>
    <div className="flow-knowledge-meta">
      <CategoryBadge category={category} />
      <FlowTime value={record.updatedAt} />
    </div>
    <h3><RecordTitle record={record} onRead={onRead} /></h3>
    {record.preview && <p className="flow-knowledge-preview"><span>{record.preview}</span></p>}
    <Tags tags={(tags ?? []).slice(0, 3)} />
    <div className="flow-knowledge-provenance">
      {authorSessionId && onOpenSession
        ? <button type="button" className="flow-author-pill" title={record.agent} onClick={() => onOpenSession(authorSessionId)}>
          <span className="flow-ellipsis">{record.author}</span> <span>↗</span>
        </button> : <span className="flow-author-pill" title={record.agent}><span className="flow-ellipsis">{record.author}</span></span>}
      <FlowEvidence paths={record.evidence} onOpen={onOpenFile} />
    </div>
  </article>;
}

function BlackboardTable({ records, onRead }: { records: readonly RecordView[]; onRead: (id: string) => void }) {
  return <table className="flow-blackboard-table" aria-label="黑板条目">
    <thead><tr><th scope="col">分类</th><th scope="col">标题</th><th scope="col">作者</th><th scope="col">证据</th><th scope="col">更新时间</th></tr></thead>
    <tbody>{records.map(record => <tr key={record.entry.id}>
      <td><CategoryBadge category={record.entry.category} /></td>
      <td><RecordTitle record={record} onRead={() => onRead(record.entry.id)} />
        {record.preview && <span className="flow-table-preview flow-ellipsis">{record.preview}</span>}
      </td>
      <td><span className="flow-ellipsis" title={record.agent}>{record.role}</span>
        {record.agent !== record.role && <span className="flow-table-preview flow-ellipsis" title={record.agent}>{record.agent}</span>}
      </td>
      <td><span className="flow-count">{record.evidence.length}</span></td>
      <td><FlowTime value={record.updatedAt} /></td>
    </tr>)}</tbody>
  </table>;
}

function BlackboardReader({ record, close, onOpenFile, onOpenSession, onLocateSession, topologySessionIds }: {
  record: RecordView; close: () => void;
} & Pick<Props, "onOpenFile" | "onOpenSession" | "onLocateSession" | "topologySessionIds">) {
  const ref = useRef<HTMLElement>(null);
  const titleId = useId();
  const { entry } = record;
  const { authorSessionId, planId, taskId } = entry;
  const canOpen = authorSessionId && onOpenSession;
  const canLocate = authorSessionId && onLocateSession && (!topologySessionIds || topologySessionIds.has(authorSessionId));
  useFocusTrap(ref, true);
  useEscapeDismiss(true, close);
  return <>
    <button type="button" className="flow-blackboard-backdrop" data-testid="research-blackboard-backdrop"
      aria-hidden="true" tabIndex={-1} onClick={close} />
    <aside ref={ref} className="flow-blackboard-reader" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <header className="flow-reader-header">
        <CategoryBadge category={entry.category} />
        <FlowTime value={record.updatedAt} full />
        <button type="button" className="flow-button flow-reader-close" aria-label="关闭黑板详情" onClick={close}>
          <Icon path={mdiClose} size={0.66} aria-hidden="true" />
        </button>
      </header>
      <div className="flow-reader-scroll flow-panel-scroll">
        <h2 id={titleId}>{record.title}</h2>
        {(canOpen || canLocate) && <div className="flow-reader-actions">
          {canOpen && <button type="button" className="flow-button flow-primary" onClick={() => {
            close();
            onOpenSession(authorSessionId);
          }}>进入作者会话 ↗</button>}
          {canLocate && <button type="button" className="flow-button" onClick={() => {
            close();
            onLocateSession(authorSessionId, planId, taskId);
          }}>在拓扑定位</button>}
        </div>}
        <div className="flow-reader-grid">
          <div>
            <p className="flow-reader-summary">{entry.summary}</p>
            {(entry.tags?.length ?? 0) > 0 && <section className="flow-reader-section">
              <h3>标签</h3><Tags tags={entry.tags} />
            </section>}
            {record.evidence.length > 0 && <section className="flow-reader-section">
              <h3>证据文件</h3><FlowEvidence paths={record.evidence} onOpen={onOpenFile && (path => { close(); onOpenFile(path); })} />
            </section>}
          </div>
          <section className="flow-reader-provenance" aria-label="来源信息">
            <h3>来源信息</h3>
            <dl>
              <dt>作者角色</dt><dd>{record.role}</dd>
              {record.agent !== record.role && <><dt>作者会话</dt><dd>{record.agent}</dd></>}
              <dt>关联 Plan</dt><dd>{record.plan || "—"}</dd>
              <dt>关联任务</dt><dd>{record.task || "—"}</dd>
              <dt>来源类型</dt><dd>{sourceLabels[entry.source] ?? entry.source}</dd>
              <dt>创建时间</dt><dd><FlowTime value={entry.createdAt} full /></dd>
              <dt>更新时间</dt><dd><FlowTime value={record.updatedAt} full /></dd>
            </dl>
          </section>
        </div>
      </div>
    </aside>
  </>;
}

export function ResearchBlackboardView({ entries, agentLabels = noLabels, planCodes, taskCodes, topologySessionIds,
  onOpenFile, onOpenSession, onLocateSession, visible = true }: Props) {
  const [category, setCategory] = useState<Category | "all">("all");
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<typeof viewModes[number][0]>("board");
  const [selectedId, setSelectedId] = useState<string>();
  useEffect(() => { if (!visible) setSelectedId(undefined); }, [visible]);

  const records = useMemo(() => entries.map((entry): RecordView => {
    const { authorSessionId, planId = "", taskId = "" } = entry;
    const role = researchRoleLabel(entry.authorRole || agentLabels.sessionRoles?.[authorSessionId]) || "协作 Agent";
    const agent = resolveAgentLabel(agentLabels, { sessionId: authorSessionId, planId, taskId, role });
    const planCode = planCodes?.get(planId);
    const taskCode = taskCodes?.get(taskKey(planId, taskId));
    const taskLabel = agentLabels.planTaskLabels?.[`${planId}:${taskId}`] ?? agentLabels.taskLabels?.[taskId] ?? taskId;
    const authorContext = taskCode ?? planCode ?? (agent === role ? "" : agent);
    return {
      entry, title: researchBlackboardTitle(entry), preview: readableLabel(entry.summary), agent, role,
      plan: planCode ?? planId, task: [taskCode, taskLabel].filter(Boolean).join(" · "),
      author: [role, authorContext].filter(Boolean).join(" · "),
      updatedAt: Number.isFinite(Date.parse(entry.updatedAt)) ? entry.updatedAt : entry.createdAt,
      evidence: flowEvidencePaths(entry.evidence ?? []),
    };
  }).sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)), [entries, agentLabels, planCodes, taskCodes]);

  const keyword = query.trim().toLowerCase();
  const matching = useMemo(() => keyword ? records.filter(record => [
    record.title, record.entry.summary, record.role, record.agent, record.plan, record.task,
    categoryMeta[record.entry.category].label, ...(record.entry.tags ?? []), ...record.evidence,
  ].join("\n").toLowerCase().includes(keyword)) : records, [records, keyword]);
  const groups = categories.map(key => ({ key, records: matching.filter(record => record.entry.category === key) }));
  const shown = category === "all" ? matching : groups.find(group => group.key === category)!.records;
  const activeGroups = groups.filter(group => group.records.length && (category === "all" || category === group.key));
  const conclusions = activeGroups.find(group => group.key === "conclusion");
  const otherGroups = activeGroups.filter(group => group.key !== "conclusion");
  const reader = visible && records.find(record => record.entry.id === selectedId);
  const renderCard = (record: RecordView) => <KnowledgeCard key={record.entry.id} record={record}
    onRead={() => setSelectedId(record.entry.id)} onOpenFile={onOpenFile} onOpenSession={onOpenSession} />;

  return <section className="flow-panel-view flow-blackboard-view" aria-label="共享黑板">
    <div className="flow-blackboard-content" inert={Boolean(reader)}>
      <div className="flow-panel-controls">
        <div className="flow-panel-filters" role="group" aria-label="黑板分类">
          <FlowFilterPill label="全部" count={matching.length} active={category === "all"} onClick={() => setCategory("all")} />
          {groups.map(group => <FlowFilterPill key={group.key} {...categoryMeta[group.key]} count={group.records.length}
            active={category === group.key} onClick={() => setCategory(group.key)} />)}
        </div>
        <FlowSearch label="搜索黑板" value={query} onChange={setQuery} />
        <div className="flow-panel-modes" role="group" aria-label="黑板视图">
          {viewModes.map(([key, label]) => <button type="button" key={key} aria-pressed={mode === key} onClick={() => setMode(key)}>{label}</button>)}
        </div>
      </div>
      <div key={`${mode}:${category}`} className="flow-blackboard-main flow-panel-scroll" data-mode={mode}>
        {!shown.length ? <p className="flow-panel-empty" role="status">
          {entries.length ? "没有符合条件的黑板条目。" : "黑板还没有研究记录。"}
        </p> : mode === "table" ? <BlackboardTable records={shown} onRead={setSelectedId} /> : <>
          {conclusions && <section className="flow-conclusion-spotlight" data-tone="green">
            <h2><span className="flow-semantic-dot" aria-hidden="true" />核心研究结论 <span className="flow-count">({conclusions.records.length})</span></h2>
            <div className="flow-conclusion-grid">{conclusions.records.map(renderCard)}</div>
          </section>}
          {otherGroups.length > 0 && <div className="flow-knowledge-grid">
            {otherGroups.map(group => <section key={group.key} className="flow-knowledge-group" data-tone={categoryMeta[group.key].tone}>
              <h2><span className="flow-semantic-dot" aria-hidden="true" />{categoryMeta[group.key].label} <span className="flow-count">({group.records.length})</span></h2>
              <div className="flow-knowledge-stack">{group.records.map(renderCard)}</div>
            </section>)}
          </div>}
        </>}
      </div>
    </div>
    {reader && <BlackboardReader record={reader} close={() => setSelectedId(undefined)}
      {...{ onOpenFile, onOpenSession, onLocateSession, topologySessionIds }} />}
  </section>;
}
