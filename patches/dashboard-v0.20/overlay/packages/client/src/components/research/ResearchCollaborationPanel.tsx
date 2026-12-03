import { Icon } from "@mdi/react";
import { mdiClose } from "@mdi/js";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { DialogPortal } from "@blackbelt-technology/pi-dashboard-client-utils/DialogPortal";
import { LayerHostProvider } from "@blackbelt-technology/pi-dashboard-client-utils/LayerPortal";
import { useEscapeDismiss } from "@blackbelt-technology/pi-dashboard-client-utils/escape-stack";
import { useFocusTrap } from "@blackbelt-technology/pi-dashboard-client-utils/useFocusTrap";
import { ResearchFlowBoard } from "./ResearchFlowBoard.js";
import { humanPlanTitle, planTaskStatusMeta, tenurePlans } from "./research-plan-topology.js";
import { buildPlanLabelLookups, cleanTaskHeadline, readableLabel, researchQueueWaitReasons, resolveAgentLabel, type AgentLabelLookups } from "./research-agent-labels.js";
import type { ResearchProjection } from "./research-projection.js";
import type {
  CollaborationNativeQueueItem,
  CollaborationPlan,
  CollaborationPlanTask,
  CollaborationSnapshot,
  CollaborationTenure,
  useResearchCollaboration,
} from "./use-research-collaboration.js";

type Controller = ReturnType<typeof useResearchCollaboration>;
const title = (tenure: CollaborationTenure, id: string, labels: AgentLabelLookups) => resolveAgentLabel(
  { ...labels, mainSessionId: tenure.mainSessionId },
  { sessionId: id, taskId: tenure.snapshots[id]?.taskId, role: tenure.snapshots[id]?.role },
);


function collaborationLabels(
  snapshot: CollaborationSnapshot,
  planLabels: ReturnType<typeof buildPlanLabelLookups>,
): AgentLabelLookups {
  const sessionTitles: Record<string, string> = {};
  const sessionRoles: Record<string, string> = {};
  const sessionTaskLabels: Record<string, string> = {};
  const sessionTaskIds: Record<string, string> = {};
  for (const row of snapshot.tenures) {
    for (const [sid, member] of Object.entries(row.snapshots ?? {})) {
      const name = readableLabel(member.title);
      const role = readableLabel(member.role);
      const task = cleanTaskHeadline({ task: member.task ?? "" });
      const taskId = readableLabel(member.taskId);
      if (name) sessionTitles[sid] = name;
      if (role) sessionRoles[sid] = role;
      if (task) sessionTaskLabels[sid] = task;
      if (taskId) sessionTaskIds[sid] = taskId;
    }
  }
  return {
    ...planLabels,
    mainSessionId: snapshot.currentMainSessionId,
    sessionTitles,
    sessionRoles: { ...planLabels.sessionRoles, ...sessionRoles },
    sessionTaskLabels: { ...sessionTaskLabels, ...planLabels.sessionTaskLabels },
    sessionTaskIds: { ...sessionTaskIds, ...planLabels.sessionTaskIds },
  };
}


function sortPlanQueuedTasks(plan: CollaborationPlan): CollaborationPlanTask[] {
  return plan.tasks
    .map((task, index) => ({ task, index }))
    .filter(({ task }) => task.status === "queued")
    .sort((a, b) => {
      const ar = a.task.queueRank ?? a.task.rank ?? a.index;
      const br = b.task.queueRank ?? b.task.rank ?? b.index;
      return ar !== br ? ar - br : a.index - b.index;
    })
    .map(({ task }) => task);
}

function hasPendingDependencies(plan: CollaborationPlan, task: CollaborationPlanTask): boolean {
  if (!task.dependsOn?.length) return false;
  return task.dependsOn.some(depId => plan.tasks.find(row => row.id === depId)?.status !== "completed");
}

function reorderIds(ids: string[], fromIdx: number, toIdx: number): string[] {
  const next = [...ids];
  const [item] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, item!);
  return next;
}

function DispatchQueueSummary({
  multiCount,
  nativeCount,
  incompleteCount = 0,
  open,
  onToggle,
}: {
  multiCount: number;
  nativeCount: number;
  incompleteCount?: number;
  open: boolean;
  onToggle: () => void;
}) {
  const total = multiCount + nativeCount;
  return (
    <div className="research-inline-bar min-w-0" aria-label="调度队列">
      {multiCount > 0 && <span className="research-queue-pill">Multi-Agent {multiCount}</span>}
      {nativeCount > 0 && <span className="research-queue-pill">Subagent {nativeCount}</span>}
      <button
        type="button"
        data-testid="research-open-queue-modal"
        className={`research-workspace-action !min-h-[24px] !px-2 !py-0 text-[11px] ${
          total > 0
            ? "primary"
            : incompleteCount > 0
            ? "border-red-500/35 text-[var(--accent-red)]"
            : ""
        }`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={onToggle}
      >
        {total > 0 ? `排队调度 (${total})` : incompleteCount > 0 ? `未完成 (${incompleteCount})` : "调度队列"}
      </button>
    </div>
  );
}

function DispatchQueueModal({
  open,
  onClose,
  controller,
  snapshot,
  multiPlans,
  nativeQueued,
  focusedPlanId = null,
  onClearFocusPlan,
  onInspectSession,
}: {
  open: boolean;
  onClose: () => void;
  controller: Controller;
  snapshot: CollaborationSnapshot;
  multiPlans: Array<{ plan: CollaborationPlan; queued: CollaborationPlanTask[] }>;
  nativeQueued: CollaborationNativeQueueItem[];
  focusedPlanId?: string | null;
  onClearFocusPlan?: () => void;
  onInspectSession?: (sessionId: string) => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const titleId = useId();
  const ref = useCallback((node: HTMLDivElement | null) => {
    panelRef.current = node;
    setPanel(node);
  }, []);
  useFocusTrap(panelRef, open);
  useEscapeDismiss(open, onClose);

  if (!open) return null;

  const { pending, queueFeedback, clearQueueFeedback } = controller;
  const labels = collaborationLabels(snapshot, buildPlanLabelLookups(snapshot.plans));
  const sessionTitleMap = labels.sessionTitles ?? {};
  const sessionTitle = (sessionId?: string) => {
    if (!sessionId) return "未知会话";
    const owner = [...snapshot.tenures].reverse().find(tenure => tenure.sessionIds.includes(sessionId));
    return resolveAgentLabel({ ...labels, mainSessionId: owner?.mainSessionId ?? snapshot.currentMainSessionId }, { sessionId });
  };

  const focusedPlan = focusedPlanId ? snapshot.plans.find(p => p.id === focusedPlanId) ?? null : null;
  const visibleMultiPlans = focusedPlan
    ? multiPlans.filter(entry => entry.plan.id === focusedPlan.id)
    : multiPlans;
  const visibleNativeQueued = focusedPlan ? [] : nativeQueued;

  // Incomplete terminal tasks (blocked / failed) in the focused plan or current tenure's plans.
  const currentTenure = snapshot.tenures.find(t => t.id === snapshot.currentTenureId) ?? null;
  const incompleteSourcePlans = focusedPlan
    ? [focusedPlan]
    : currentTenure
    ? tenurePlans(snapshot, currentTenure)
    : snapshot.plans;
  const incompleteTasks = incompleteSourcePlans.flatMap(plan =>
    plan.tasks
      .filter(task => {
        const tone = planTaskStatusMeta(task.status, task.error).tone;
        return tone === "blocked" || tone === "failed";
      })
      .map(task => ({ plan, task, meta: planTaskStatusMeta(task.status, task.error) })),
  );
  const cancelledTasks = incompleteSourcePlans.flatMap(plan => plan.tasks)
    .filter(task => planTaskStatusMeta(task.status, task.error).tone === "cancelled");

  // Group queued native subagents by parentSessionId so native-reorder operates per parent scope.
  const nativeGroups = new Map<string, CollaborationNativeQueueItem[]>();
  for (const row of visibleNativeQueued) {
    const key = row.parentSessionId ?? "__unknown__";
    const list = nativeGroups.get(key) ?? [];
    list.push(row);
    nativeGroups.set(key, list);
  }
  for (const [key, list] of nativeGroups) {
    nativeGroups.set(
      key,
      [...list].sort((a, b) => (a.rank ?? Number.MAX_SAFE_INTEGER) - (b.rank ?? Number.MAX_SAFE_INTEGER)),
    );
  }

  return (
    <DialogPortal>
      <div className="research-queue-modal-layer">
        <div className="research-queue-modal-backdrop" onClick={onClose} />
        <div
          ref={ref}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          data-testid="research-dispatch-queue-modal"
          className="research-queue-modal"
        >
          <header className="research-queue-modal-header">
            <div className="min-w-0">
              <p className="research-eyebrow">调度队列管理</p>
              <h2 id={titleId} className="truncate text-[15px] font-semibold text-[var(--text-primary)]">
                {focusedPlan ? humanPlanTitle(focusedPlan, sessionTitleMap) : "排队顺序与优先启动"}
              </h2>
              <p className="mt-0.5 text-[11px] text-[var(--text-tertiary)]">
                并发配额：Multi-Agent {snapshot.limits.maxMultiAgents} · Subagent {snapshot.limits.maxSubagents}
                {cancelledTasks.length > 0 && <span className="ml-2 rounded border border-[var(--border-primary)] bg-[var(--bg-tertiary)] px-1.5">已取消 {cancelledTasks.length}</span>}
                {focusedPlan && onClearFocusPlan && (
                  <>
                    {" · "}
                    <button
                      type="button"
                      className="text-[var(--accent-text)] underline hover:opacity-80"
                      onClick={onClearFocusPlan}
                    >
                      查看全部 Plan 队列
                    </button>
                  </>
                )}
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭调度队列弹窗"
              className="rounded-md p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Icon path={mdiClose} size={0.8} />
            </button>
          </header>

          <div className="research-queue-modal-body space-y-4">
            <LayerHostProvider host={panel}>
              {queueFeedback && (
                <div
                  role="status"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-2.5 py-1.5 text-[11px] text-[var(--accent-text)]"
                >
                  <span>{queueFeedback}</span>
                  <button
                    type="button"
                    className="text-[11px] underline hover:opacity-80"
                    onClick={clearQueueFeedback}
                  >
                    关闭
                  </button>
                </div>
              )}

              <section className="space-y-1.5" aria-label="Multi-Agent 排队队列">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-medium text-[var(--text-secondary)]">
                  <span>Multi-Agent 排队队列</span>
                  <span className="text-[10.5px] text-[var(--text-tertiary)]">可调整顺序或插队优先启动（空出并发槽位时立即生效）</span>
                </div>
                {visibleMultiPlans.length > 0 ? (
                  <ol className="space-y-1.5" data-testid="research-multi-agent-queue">
                    {visibleMultiPlans.flatMap(({ plan, queued }) => {
                      const owner = snapshot.tenures.find(tenure => tenure.id === plan.tenureId);
                      const isCurrentTenure = !plan.tenureId || plan.tenureId === snapshot.currentTenureId;
                      const queuedIds = queued.map(item => item.id);
                      const queueRevision = plan.revision ?? 1;
                      return queued.map((task, idx) => {
                        const depsPending = hasPendingDependencies(plan, task);
                        const paused = plan.schedulingPaused === true;
                        const reasonKey = task.waitingReason ?? task.queueReason ?? "";
                        const reasonText = paused
                          ? "已暂停"
                          : depsPending
                            ? "等待前置任务"
                            : researchQueueWaitReasons[reasonKey] ?? "等待调度";
                        const canStart = isCurrentTenure && snapshot.adopted && !pending && !paused && !depsPending;
                        const startTitle = !isCurrentTenure
                          ? "历史批次不可操作"
                          : paused
                            ? "当前计划调度已暂停"
                            : depsPending
                              ? "存在未完成的前置依赖任务"
                              : "优先插队启动（并发满时排至队首）";
                        return (
                          <li key={`${plan.id}:${task.id}`} className="win11-card-subtle flex flex-wrap items-start justify-between gap-2 p-2.5 text-xs">
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono text-[10.5px] text-[var(--text-tertiary)]">#{idx + 1}</span>
                                <strong>{task.role}</strong>
                                <span className="rounded border border-amber-500/35 bg-amber-500/10 px-1.5 py-0 text-[10px] font-medium text-[var(--accent-orange)]">
                                  Queued
                                </span>
                                <span className="text-[11px] text-[var(--text-secondary)]">{reasonText}</span>
                              </div>
                              <p className="break-words text-[var(--text-primary)]">{readableLabel(task.task) || resolveAgentLabel(labels, {
                                sessionId: task.sessionId, planId: plan.id, taskId: task.id, role: task.role,
                              })}</p>
                              <p className="text-[11px] text-[var(--text-tertiary)]">
                                {humanPlanTitle(plan, sessionTitleMap)} · {owner ? `批次 #${owner.ordinal} · ${title(owner, plan.parentSessionId, labels)}` : sessionTitle(plan.parentSessionId)}
                              </p>
                            </div>
                            {isCurrentTenure && (
                              <div className="flex shrink-0 flex-wrap items-center gap-1">
                                <button
                                  type="button"
                                  className="research-workspace-action primary !min-h-[24px] !px-2 !py-0 text-[11px]"
                                  aria-label={`插队启动 ${task.role}`}
                                  title={startTitle}
                                  disabled={!canStart}
                                  onClick={() => {
                                    void controller.change({
                                      action: "start",
                                      sessionId: plan.parentSessionId,
                                      planId: plan.id,
                                      taskId: task.id,
                                      queueRevision,
                                    });
                                  }}
                                >
                                  优先启动
                                </button>
                                {queued.length > 1 && (
                                  <>
                                    <button
                                      type="button"
                                      className="research-workspace-action !min-h-[24px] !px-1.5 !py-0 text-[11px]"
                                      aria-label={`置顶 ${task.role}`}
                                      disabled={idx === 0 || pending || !snapshot.adopted}
                                      onClick={() => {
                                        void controller.change({
                                          action: "reorder",
                                          sessionId: plan.parentSessionId,
                                          planId: plan.id,
                                          taskIds: reorderIds(queuedIds, idx, 0),
                                          queueRevision,
                                        });
                                      }}
                                    >
                                      置顶
                                    </button>
                                    <button
                                      type="button"
                                      className="research-workspace-action !min-h-[24px] !px-1.5 !py-0 text-[11px]"
                                      aria-label={`上移 ${task.role}`}
                                      disabled={idx === 0 || pending || !snapshot.adopted}
                                      onClick={() => {
                                        void controller.change({
                                          action: "reorder",
                                          sessionId: plan.parentSessionId,
                                          planId: plan.id,
                                          taskIds: reorderIds(queuedIds, idx, idx - 1),
                                          queueRevision,
                                        });
                                      }}
                                    >
                                      ↑
                                    </button>
                                    <button
                                      type="button"
                                      className="research-workspace-action !min-h-[24px] !px-1.5 !py-0 text-[11px]"
                                      aria-label={`下移 ${task.role}`}
                                      disabled={idx === queued.length - 1 || pending || !snapshot.adopted}
                                      onClick={() => {
                                        void controller.change({
                                          action: "reorder",
                                          sessionId: plan.parentSessionId,
                                          planId: plan.id,
                                          taskIds: reorderIds(queuedIds, idx, idx + 1),
                                          queueRevision,
                                        });
                                      }}
                                    >
                                      ↓
                                    </button>
                                  </>
                                )}
                              </div>
                            )}
                          </li>
                        );
                      });
                    })}
                  </ol>
                ) : (
                  <p className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-primary)] px-3 py-2.5 text-xs text-[var(--text-tertiary)]">
                    {focusedPlan ? "该 Plan 当前没有排队中的 Multi-Agent 任务。" : "当前没有排队中的 Multi-Agent 任务。"}
                  </p>
                )}
              </section>

              {visibleNativeQueued.length > 0 && (
                <section className="space-y-1.5" aria-label="Subagent 排队队列">
                  <div className="text-[11px] font-medium text-[var(--text-secondary)]">Subagent 排队队列</div>
                  <ol className="space-y-1.5" data-testid="research-subagent-queue">
                    {[...nativeGroups.entries()].flatMap(([parentKey, group]) => {
                      const reorderableIds = group.map(item => item.id).filter((id): id is string => Boolean(id));
                      const canReorderGroup = parentKey !== "__unknown__"
                        && reorderableIds.length === group.length
                        && group.length > 1
                        && (!group[0]?.tenureId || group[0].tenureId === snapshot.currentTenureId)
                        && snapshot.adopted;
                      return group.map((row, idx) => {
                        const roleName = row.role ?? "Subagent";
                        const reasonText = researchQueueWaitReasons[row.queueReason ?? ""] ?? "等待 Subagent 槽位";
                        return (
                          <li key={row.id ?? row.requestId ?? `${parentKey}-${idx}`} className="win11-card-subtle flex flex-wrap items-start justify-between gap-2 p-2.5 text-xs">
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono text-[10.5px] text-[var(--text-tertiary)]">#{idx + 1}</span>
                                <strong>{roleName}</strong>
                                <span className="rounded border border-purple-500/35 bg-purple-500/10 px-1.5 py-0 text-[10px] font-medium text-[var(--accent-purple-text)]">
                                  Queued
                                </span>
                                <span className="text-[11px] text-[var(--text-secondary)]">{reasonText}</span>
                                {row.model && <span className="font-mono text-[10.5px] text-[var(--text-tertiary)]">{row.model}</span>}
                              </div>
                              {readableLabel(row.task) && <p className="break-words text-[var(--text-primary)]">{readableLabel(row.task)}</p>}
                              {row.parentSessionId && (
                                <p className="text-[11px] text-[var(--text-tertiary)]">父会话：{sessionTitle(row.parentSessionId)}</p>
                              )}
                            </div>
                            {canReorderGroup && (
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  type="button"
                                  className="research-workspace-action !min-h-[24px] !px-1.5 !py-0 text-[11px]"
                                  aria-label={`置顶 Subagent ${roleName}`}
                                  disabled={idx === 0 || pending}
                                  onClick={() => {
                                    void controller.change({
                                      action: "native-reorder",
                                      sessionId: parentKey,
                                      taskIds: reorderIds(reorderableIds, idx, 0),
                                    });
                                  }}
                                >
                                  置顶
                                </button>
                                <button
                                  type="button"
                                  className="research-workspace-action !min-h-[24px] !px-1.5 !py-0 text-[11px]"
                                  aria-label={`上移 Subagent ${roleName}`}
                                  disabled={idx === 0 || pending}
                                  onClick={() => {
                                    void controller.change({
                                      action: "native-reorder",
                                      sessionId: parentKey,
                                      taskIds: reorderIds(reorderableIds, idx, idx - 1),
                                    });
                                  }}
                                >
                                  ↑
                                </button>
                                <button
                                  type="button"
                                  className="research-workspace-action !min-h-[24px] !px-1.5 !py-0 text-[11px]"
                                  aria-label={`下移 Subagent ${roleName}`}
                                  disabled={idx === group.length - 1 || pending}
                                  onClick={() => {
                                    void controller.change({
                                      action: "native-reorder",
                                      sessionId: parentKey,
                                      taskIds: reorderIds(reorderableIds, idx, idx + 1),
                                    });
                                  }}
                                >
                                  ↓
                                </button>
                              </div>
                            )}
                          </li>
                        );
                      });
                    })}
                  </ol>
                </section>
              )}

              {incompleteTasks.length > 0 && (
                <section className="space-y-1.5" aria-label="受阻或未完成任务" data-testid="research-incomplete-tasks">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-medium text-[var(--accent-red)]">
                    <span>受阻 / 失败未完成任务 ({incompleteTasks.length})</span>
                    <span className="text-[10.5px] font-normal text-[var(--text-tertiary)]">已按受阻/失败终态结算，不在排队队列中</span>
                  </div>
                  <ol className="space-y-1.5">
                    {incompleteTasks.map(({ plan, task, meta }) => (
                      <li key={`${plan.id}:${task.id}`} className="win11-card-subtle flex flex-wrap items-start justify-between gap-2 border-l-2 border-l-[var(--accent-red)] p-2.5 text-xs">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <strong>{task.role}</strong>
                            <span className="rounded border border-red-500/35 bg-red-500/15 px-1.5 py-0 text-[10px] font-semibold text-[var(--accent-red)]">
                              {meta.label}
                            </span>
                            <span className="text-[10.5px] text-[var(--text-tertiary)]">
                              {humanPlanTitle(plan, sessionTitleMap)}
                            </span>
                          </div>
                          {task.sessionId && (
                            <p className="text-[11px] font-medium text-[var(--text-primary)]">{sessionTitle(task.sessionId)}</p>
                          )}
                          {(task.error || task.summary) && (
                            <p className="break-words text-[11px] text-[var(--text-secondary)]">
                              {task.error ? `原因：${task.error}` : task.summary}
                            </p>
                          )}
                        </div>
                        {task.sessionId && onInspectSession && (
                          <button
                            type="button"
                            className="research-workspace-action !min-h-[24px] !px-2 !py-0 text-[11px] text-[var(--accent-text)]"
                            onClick={() => onInspectSession(task.sessionId!)}
                          >
                            查看会话详情
                          </button>
                        )}
                      </li>
                    ))}
                  </ol>
                </section>
              )}
            </LayerHostProvider>
          </div>
        </div>
      </div>
    </DialogPortal>
  );
}

function Limits({ controller, snapshot }: { controller: Controller; snapshot: CollaborationSnapshot }) {
  const [multi, setMulti] = useState(String(snapshot.limits.maxMultiAgents));
  const [subs, setSubs] = useState(String(snapshot.limits.maxSubagents));
  const [rangeNotice, setRangeNotice] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  const draftRef = useRef({ multi, subs });
  draftRef.current = { multi, subs };
  const lastServerRef = useRef(snapshot.limits);
  const debounceRef = useRef<number | undefined>(undefined);
  const savedTimerRef = useRef<number | undefined>(undefined);
  const queuedCommitRef = useRef<{ maxMultiAgents: number; maxSubagents: number } | null>(null);

  useEffect(() => {
    if (
      snapshot.limits.maxMultiAgents !== lastServerRef.current.maxMultiAgents
      || snapshot.limits.maxSubagents !== lastServerRef.current.maxSubagents
    ) {
      lastServerRef.current = snapshot.limits;
      setMulti(String(snapshot.limits.maxMultiAgents));
      setSubs(String(snapshot.limits.maxSubagents));
      setRangeNotice(null);
    }
  }, [snapshot.limits]);

  useEffect(() => () => {
    window.clearTimeout(debounceRef.current);
    window.clearTimeout(savedTimerRef.current);
  }, []);

  type ParsedLimits =
    | { ok: false; error: string }
    | { ok: true; maxMultiAgents: number; maxSubagents: number };

  const parseLimits = (rawMulti: string, rawSubs: string): ParsedLimits | null => {
    if (!rawMulti || !rawSubs) return null;
    const m = Number.parseInt(rawMulti, 10);
    const s = Number.parseInt(rawSubs, 10);
    if (!Number.isSafeInteger(m) || m < 1 || m > snapshot.limitMaximums.maxMultiAgents) {
      return { ok: false, error: `Multi-Agent 范围 1–${snapshot.limitMaximums.maxMultiAgents}` };
    }
    if (!Number.isSafeInteger(s) || s < 1 || s > snapshot.limitMaximums.maxSubagents) {
      return { ok: false, error: `Subagent 范围 1–${snapshot.limitMaximums.maxSubagents}` };
    }
    return { ok: true, maxMultiAgents: m, maxSubagents: s };
  };

  const commitValues = (rawMulti: string, rawSubs: string) => {
    if (!snapshot.adopted) return;
    const parsed = parseLimits(rawMulti, rawSubs);
    if (!parsed) return;
    if (!parsed.ok) {
      setRangeNotice(parsed.error);
      return;
    }
    setRangeNotice(null);
    const nextLimits = { maxMultiAgents: parsed.maxMultiAgents, maxSubagents: parsed.maxSubagents };
    if (
      nextLimits.maxMultiAgents === snapshot.limits.maxMultiAgents
      && nextLimits.maxSubagents === snapshot.limits.maxSubagents
    ) {
      return;
    }
    if (controller.pending) {
      queuedCommitRef.current = nextLimits;
      return;
    }
    queuedCommitRef.current = null;
    void controller.change({ action: "limits", ...nextLimits }).then(ok => {
      if (!ok) return;
      setSavedNotice(true);
      window.clearTimeout(savedTimerRef.current);
      savedTimerRef.current = window.setTimeout(() => setSavedNotice(false), 1800);
    });
  };

  // Flush any edit that arrived while a previous mutation was in flight.
  useEffect(() => {
    if (!controller.pending && queuedCommitRef.current && snapshot.adopted) {
      const next = queuedCommitRef.current;
      queuedCommitRef.current = null;
      if (
        next.maxMultiAgents !== snapshot.limits.maxMultiAgents
        || next.maxSubagents !== snapshot.limits.maxSubagents
      ) {
        void controller.change({ action: "limits", ...next }).then(ok => {
          if (!ok) return;
          setSavedNotice(true);
          window.clearTimeout(savedTimerRef.current);
          savedTimerRef.current = window.setTimeout(() => setSavedNotice(false), 1800);
        });
      }
    }
  }, [controller, snapshot.adopted, snapshot.limits.maxMultiAgents, snapshot.limits.maxSubagents]);

  const scheduleCommit = (nextMulti: string, nextSubs: string) => {
    draftRef.current = { multi: nextMulti, subs: nextSubs };
    const parsed = parseLimits(nextMulti, nextSubs);
    setRangeNotice(parsed && !parsed.ok ? parsed.error : null);
    window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => {
      commitValues(draftRef.current.multi, draftRef.current.subs);
    }, 300);
  };

  const flushOrRestore = () => {
    window.clearTimeout(debounceRef.current);
    const current = draftRef.current;
    const parsed = parseLimits(current.multi, current.subs);
    if (!parsed || !parsed.ok) {
      setMulti(String(snapshot.limits.maxMultiAgents));
      setSubs(String(snapshot.limits.maxSubagents));
      setRangeNotice(null);
      return;
    }
    commitValues(current.multi, current.subs);
  };

  return (
    <form
      className="research-inline-bar"
      aria-label="并发配额"
      onSubmit={event => {
        event.preventDefault();
        flushOrRestore();
      }}
    >
      <span className="text-[11px] font-medium text-[var(--text-secondary)] whitespace-nowrap">并发配额</span>
      <label className="inline-flex items-center gap-1.5 text-xs whitespace-nowrap" title="整棵协作树共享的 Multi-Agent 并发数，包括子会话及其各层后代">
        <span className="text-[var(--text-tertiary)]">Multi-Agent</span>
        <input
          className="research-quota-input"
          aria-label="Multi-Agent 并发数"
          type="text"
          inputMode="numeric"
          pattern="[0-9]*"
          disabled={!snapshot.adopted}
          value={multi}
          onChange={event => {
            const cleaned = event.target.value.replace(/\D/g, "");
            setMulti(cleaned);
            scheduleCommit(cleaned, draftRef.current.subs);
          }}
          onBlur={flushOrRestore}
          onKeyDown={event => {
            if (event.key === "Enter") {
              event.preventDefault();
              flushOrRestore();
            }
          }}
        />
      </label>
      <label className="inline-flex items-center gap-1.5 text-xs whitespace-nowrap" title="每个会话可同时运行的原生 Subagent 数量">
        <span className="text-[var(--text-tertiary)]">Subagent</span>
        <input
          className="research-quota-input"
          aria-label="Subagent 并发数"
          type="text"
          inputMode="numeric"
          pattern="[0-9]*"
          disabled={!snapshot.adopted}
          value={subs}
          onChange={event => {
            const cleaned = event.target.value.replace(/\D/g, "");
            setSubs(cleaned);
            scheduleCommit(draftRef.current.multi, cleaned);
          }}
          onBlur={flushOrRestore}
          onKeyDown={event => {
            if (event.key === "Enter") {
              event.preventDefault();
              flushOrRestore();
            }
          }}
        />
      </label>
      {controller.pending && (
        <span className="text-[10.5px] text-[var(--text-secondary)] whitespace-nowrap">同步中…</span>
      )}
      {!controller.pending && rangeNotice && (
        <span className="text-[10.5px] text-[var(--severity-warning-fg)] whitespace-nowrap">{rangeNotice}</span>
      )}
      {!controller.pending && !rangeNotice && savedNotice && (
        <span className="text-[10.5px] text-[var(--accent-green-text)] whitespace-nowrap">已生效</span>
      )}
    </form>
  );
}

export function getCollaborationQueueData(snapshot: CollaborationSnapshot | null) {
  if (!snapshot) {
    return {
      multiPlans: [] as Array<{ plan: CollaborationPlan; queued: CollaborationPlanTask[] }>,
      multiQueuedCount: 0,
      nativeQueued: [] as CollaborationNativeQueueItem[],
      totalQueued: 0,
      incompleteCount: 0,
    };
  }
  const multiPlans = snapshot.plans
    .map(plan => ({ plan, queued: sortPlanQueuedTasks(plan) }))
    .filter(({ queued }) => queued.length > 0);
  const multiQueuedCount = multiPlans.reduce((sum, entry) => sum + entry.queued.length, 0);
  const nativeQueued = snapshot.nativeQueue.filter(row => row.status === "queued");
  const currentTenure = snapshot.tenures.find(t => t.id === snapshot.currentTenureId) ?? null;
  const activePlans = currentTenure ? tenurePlans(snapshot, currentTenure) : [];
  const incompleteCount = activePlans.reduce(
    (sum, plan) => sum + plan.tasks.filter(task => ["blocked", "failed"].includes(planTaskStatusMeta(task.status, task.error).tone)).length,
    0,
  );
  return {
    multiPlans,
    multiQueuedCount,
    nativeQueued,
    totalQueued: multiQueuedCount + nativeQueued.length,
    incompleteCount,
  };
}

export function ResearchCollaborationMetaControls({
  controller,
  queueOpen,
  onToggleQueue,
}: {
  controller: Controller;
  queueOpen: boolean;
  onToggleQueue: () => void;
}) {
  const { snapshot } = controller;
  if (!snapshot) return null;
  const { multiQueuedCount, nativeQueued, incompleteCount } = getCollaborationQueueData(snapshot);
  return (
    <>
      <Limits key={controller.scope} controller={controller} snapshot={snapshot} />
      <span aria-hidden="true" className="hidden sm:inline-block h-3.5 w-px bg-[var(--border-subtle)] shrink-0" />
      <DispatchQueueSummary
        multiCount={multiQueuedCount}
        nativeCount={nativeQueued.length}
        incompleteCount={incompleteCount}
        open={queueOpen}
        onToggle={onToggleQueue}
      />
    </>
  );
}

export function ResearchDispatchQueueDrawer({
  controller,
  queueOpen,
  onClose,
  focusedPlanId = null,
  onClearFocusPlan,
  onInspectSession,
}: {
  controller: Controller;
  queueOpen: boolean;
  onClose: () => void;
  focusedPlanId?: string | null;
  onClearFocusPlan?: () => void;
  onInspectSession?: (sessionId: string) => void;
}) {
  const { snapshot } = controller;
  if (!snapshot) return null;
  const { multiPlans, nativeQueued } = getCollaborationQueueData(snapshot);
  return (
    <DispatchQueueModal
      open={queueOpen}
      onClose={onClose}
      controller={controller}
      snapshot={snapshot}
      multiPlans={multiPlans}
      nativeQueued={nativeQueued}
      focusedPlanId={focusedPlanId}
      onClearFocusPlan={onClearFocusPlan}
      onInspectSession={onInspectSession}
    />
  );
}

export function ResearchCollaborationPanel({
  controller,
  projection,
  objective,
  sessionTitles,
  sessionCosts,
  stale,
  visible,
  hideInlineToolbar = false,
  highlightedPlanId = null,
  onOpenQueue,
  onOpenTodo,
  onOpenSession,
  onOpenEvidence,
}: {
  controller: Controller;
  projection: ResearchProjection;
  objective?: string | null;
  sessionTitles: Readonly<Record<string, string>>;
  sessionCosts?: Readonly<Record<string, number>>;
  stale: boolean;
  visible: boolean;
  hideInlineToolbar?: boolean;
  highlightedPlanId?: string | null;
  onOpenQueue?: (planId?: string) => void;
  onOpenTodo?: (planId: string) => void;
  onOpenSession: (sessionId: string) => void;
  onOpenEvidence?: (path: string) => void;
}) {
  const { snapshot, pending, error } = controller;
  const [removing, setRemoving] = useState<{ tenureId: string; sessionId: string; name: string } | null>(null);
  const { multiPlans, multiQueuedCount, nativeQueued, incompleteCount } = getCollaborationQueueData(snapshot);
  const [localQueueOpen, setLocalQueueOpen] = useState(false);
  const [localFocusedPlanId, setLocalFocusedPlanId] = useState<string | null>(null);
  useEffect(() => { setRemoving(null); }, [controller.scope]);

  const handleOpenQueue = (planId?: string) => {
    if (onOpenQueue) {
      onOpenQueue(planId);
      return;
    }
    setLocalFocusedPlanId(planId ?? null);
    setLocalQueueOpen(true);
  };

  return <section className="flex min-h-0 min-w-0 flex-1 flex-col gap-2.5" data-testid="research-agent-topology">
    {error && <p role="alert" className="research-warning shrink-0 text-xs">状态异常 · {error}</p>}
    {!snapshot ? <p className="text-xs text-[var(--text-secondary)]">{error ? "等待同步协作状态。" : "加载协作状态…"}</p> : <>
      {!hideInlineToolbar && (
        <>
          <div className="research-collab-toolbar shrink-0">
            <Limits key={controller.scope} controller={controller} snapshot={snapshot} />
            <DispatchQueueSummary
              multiCount={multiQueuedCount}
              nativeCount={nativeQueued.length}
              incompleteCount={incompleteCount}
              open={localQueueOpen}
              onToggle={() => {
                setLocalFocusedPlanId(null);
                setLocalQueueOpen(value => !value);
              }}
            />
          </div>
          <DispatchQueueModal
            open={localQueueOpen}
            onClose={() => setLocalQueueOpen(false)}
            controller={controller}
            snapshot={snapshot}
            multiPlans={multiPlans}
            nativeQueued={nativeQueued}
            focusedPlanId={localFocusedPlanId}
            onClearFocusPlan={() => setLocalFocusedPlanId(null)}
          />
        </>
      )}
      {removing && <div role="group" aria-label="确认移除节点" className="win11-card-subtle flex shrink-0 flex-wrap items-center gap-2 p-2.5 text-xs">
        <span>从本批次移除「{removing.name}」及下级节点？（原会话与聊天记录会保留）</span>
        <button type="button" className="research-workspace-action" disabled={pending} onClick={() => {
          void controller.change({ action: "detach", tenureId: removing.tenureId, sessionId: removing.sessionId }).then(ok => { if (ok) setRemoving(null); });
        }}>确认移除</button>
        <button type="button" className="research-workspace-action" disabled={pending} onClick={() => setRemoving(null)}>取消</button>
      </div>}
      <ResearchFlowBoard
        key={controller.scope}
        snapshot={snapshot}
        projection={projection}
        objective={objective}
        sessionTitles={sessionTitles}
        sessionCosts={sessionCosts}
        onOpenSession={onOpenSession}
        onOpenFile={onOpenEvidence}
        onOpenQueue={onOpenQueue || !hideInlineToolbar ? handleOpenQueue : undefined}
        onOpenTodo={onOpenTodo}
        onRemoveSession={(tenureId, sessionId, name) => setRemoving({ tenureId, sessionId, name })}
        highlightedPlanId={highlightedPlanId}
        stale={stale}
        visible={visible}
      />
    </>}
  </section>;
}
