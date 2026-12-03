import { useMemo } from "react";
import { ClaudePlanStrip } from "../chat/ClaudePlanStrip.js";
import type { PlanItem } from "../../lib/chat/session-plan.js";
import { cleanTaskHeadline, researchRoleLabel } from "./research-agent-labels.js";
import { collaborationSessionTitles, mainWavePlans, researchWaves, shortTopicHeadline } from "./research-flow-data.js";
import { planTaskStatusMeta, summarizePlansForScope, type PlansAggregateSummary, type PlanSummary } from "./research-plan-topology.js";
import { useResearchCollaboration } from "./use-research-collaboration.js";

function hasOpenTasks(plan: PlanSummary) {
  return plan.inProgress + plan.queued + plan.blocked + plan.failed > 0;
}

function CaptainPlanProgress({ summary }: { summary: PlansAggregateSummary }) {
  const { totalPlans, endedPlans, completedTasks, effectiveTotalTasks, cancelledTasks, blockedTasks, failedTasks, progressPercent } = summary;
  const incomplete = blockedTasks + failedTasks;
  const incompletePercent = effectiveTotalTasks ? Math.min(100 - progressPercent, Math.round(incomplete / effectiveTotalTasks * 100)) : 0;

  return (
    <div data-testid="canvas-captain-plan-progress" className="flex items-center gap-2 text-[9.5px]">
      <span className="shrink-0 font-medium text-[var(--text-secondary)]">计划 {totalPlans > 0 ? `${endedPlans}/${totalPlans}` : "待制定"}</span>
      {totalPlans > 0 && (
        <>
          <div role="progressbar" aria-label="主 Agent Plan 完成进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressPercent}
            className="flex h-1 min-w-[36px] flex-1 overflow-hidden rounded-full bg-[var(--bg-tertiary)]">
            <div className="h-full bg-[var(--accent-green)]" style={{ width: `${progressPercent}%` }} />
            {incompletePercent > 0 && <div className="h-full bg-[var(--accent-red)]" style={{ width: `${incompletePercent}%` }} />}
          </div>
          <span className="shrink-0 font-mono text-[var(--text-tertiary)]">
            {completedTasks}/{effectiveTotalTasks}
            {cancelledTasks > 0 && <span className="ml-1">已取消 {cancelledTasks}</span>}
            {incomplete > 0 && <span className="ml-1 text-[var(--accent-red)]">({incomplete}受阻)</span>}
          </span>
        </>
      )}
    </div>
  );
}

export function ResearchMainPlanProgress({
  summary,
  sessionTitles,
  selectedPlanId,
  onSelectPlan,
  onOpenTodo,
  compact = false,
  testId = "research-main-plan-progress",
}: {
  summary: PlansAggregateSummary;
  sessionTitles?: Readonly<Record<string, string>>;
  selectedPlanId?: string | null;
  onSelectPlan?: (planId: string) => void;
  onOpenTodo?: (planId: string, taskId?: string) => void;
  compact?: boolean;
  testId?: string;
}) {
  if (compact) return <CaptainPlanProgress summary={summary} />;

  const waves = [...summary.plans].reverse().sort((a, b) =>
    (Date.parse(b.createdAt ?? "") || 0) - (Date.parse(a.createdAt ?? "") || 0));
  const selected = waves.find(plan => plan.id === selectedPlanId)
    ?? waves.find(plan => plan.inProgress > 0)
    ?? waves.find(hasOpenTasks)
    ?? waves[0];
  const items = (selected?.tasks ?? []).map((task): PlanItem => ({
    id: task.id,
    content: shortTopicHeadline(cleanTaskHeadline(task, sessionTitles)) || researchRoleLabel(task.role) || "任务",
    status: task.rawStatus === "pending" ? "pending" : planTaskStatusMeta(task.rawStatus, task.error).tone,
  }));
  const waveCode = (index: number) => `Plan${waves.length - index}`;

  return (
    <ClaudePlanStrip
      expansionKey={selected?.id}
      testId={testId}
      title={selected ? waveCode(waves.indexOf(selected)) : undefined}
      items={items}
      emptyLabel={selected?.isCancelled ? "已取消" : undefined}
      defaultExpanded={waves.some(hasOpenTasks)}
      onSelectItem={selected && onOpenTodo ? item => onOpenTodo(selected.id, item.id) : undefined}
      controls={selected && (onSelectPlan || onOpenTodo) ? (
        <>
          {onSelectPlan && <div className="claude-plan-strip__waves" role="group" aria-label="波次">
            {waves.map((plan, index) => (
              <button key={plan.id} type="button" className="claude-plan-strip__control"
                title={plan.label} aria-pressed={plan.id === selected.id} onClick={() => onSelectPlan(plan.id)}>
                {waveCode(index)} {plan.isCancelled && plan.effectiveTotal === 0 ? "已取消" : `${plan.completed}/${plan.effectiveTotal}`}
              </button>
            ))}
          </div>}
          {onOpenTodo && <button type="button" className="claude-plan-strip__control"
            data-testid="plan-progress-open-todo" aria-haspopup="dialog" onClick={() => onOpenTodo(selected.id)}>
            完整待办
          </button>}
        </>
      ) : undefined}
    />
  );
}

export function ResearchSessionPlanStrip({ cwd, connectionGeneration }: { cwd: string; connectionGeneration: number }) {
  const { snapshot } = useResearchCollaboration(cwd, true, connectionGeneration, { poll: false });
  const sessionTitles = useMemo(() => collaborationSessionTitles(snapshot), [snapshot]);
  const summary = useMemo(() => {
    if (!snapshot?.adopted) return null;
    const waves = researchWaves(snapshot, sessionTitles).filter(wave => wave.plan.tasks.length > 0);
    const tenure = waves.find(wave => wave.tenure.id === snapshot.currentTenureId)?.tenure ?? waves[0]?.tenure;
    const plans = tenure
      ? waves.filter(wave => wave.tenure.id === tenure.id).map(wave => wave.plan)
      : mainWavePlans(snapshot).filter(plan => plan.tasks.length > 0);
    return plans.length ? summarizePlansForScope(plans, { sessionTitles }) : null;
  }, [snapshot, sessionTitles]);

  return summary && <ResearchMainPlanProgress summary={summary} sessionTitles={sessionTitles} testId="session-research-plan" />;
}
