import type { CollaborationPlan } from "./use-research-collaboration.js";

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const machineId = `(?:session-)?${uuid}|session-[0-9a-f]{24,}|#[0-9a-f]{6,}|(?:dispatch|message)-[0-9a-f]+`;
const opaqueId = new RegExp(`^(?:${machineId}|[0-9a-f]{24,}|[0-9a-f]{8}-[0-9a-f-]+…)$`, "i");
// Bare hex can also be a digest or part of an artifact filename.
const standaloneHex = "(?<![a-z0-9_/.-])(?<!sha256:)[0-9a-f]{24,}(?![a-z0-9_-]|\\.[a-z0-9])";
const embeddedId = new RegExp(`(?<![a-z0-9])(?:${machineId})(?![a-z0-9])|${standaloneHex}`, "gi");

export function isOpaqueSessionId(value?: string | null): boolean {
  return opaqueId.test(value?.trim() ?? "");
}

export function replaceSessionIds(text: string, labelFor: (id: string) => string = () => "协作 Agent"): string {
  return text.replace(embeddedId, id => labelFor(id.replace(/^session-/i, "")));
}

export function readableLabel(value?: string | null): string {
  const label = typeof value === "string" ? value.trim() : "";
  return isOpaqueSessionId(label) ? "" : replaceSessionIds(label);
}

type LabelMap = Readonly<Record<string, string>>;

export function cleanTaskHeadline(task: { task?: string | null; sessionId?: string | null }, sessionTitles?: LabelMap): string {
  const linked = task.sessionId && readableLabel(sessionTitles?.[task.sessionId]);
  if (linked) return linked;
  const text = (task.task ?? "").trim().replace(/^(?:(?:任务名|会话名建议|目标|科研补缺|科研首次全程分析)\s*[：:]\s*)+/, "");
  const first = text.split(/[。！？\n]|\.\s/, 1)[0] ?? "";
  return readableLabel(first.replace(/[（(]\s*mp-\d+\s*[）)]/gi, "").replace(/\s+/g, " "));
}

export interface AgentLabelLookups {
  mainSessionId?: string | null;
  sessionTitles?: LabelMap;
  sessionRoles?: LabelMap;
  sessionTaskLabels?: LabelMap;
  sessionTaskIds?: LabelMap;
  planTaskLabels?: LabelMap;
  planTaskRoles?: LabelMap;
  taskLabels?: LabelMap;
}

export function buildPlanLabelLookups(plans: readonly CollaborationPlan[]) {
  const planTaskLabels: Record<string, string> = Object.create(null);
  const planTaskRoles: Record<string, string> = Object.create(null);
  const sessionTaskLabels: Record<string, string> = Object.create(null);
  const sessionTaskIds: Record<string, string> = Object.create(null);
  const sessionRoles: Record<string, string> = Object.create(null);
  const taskLabels: Record<string, string> = Object.create(null);
  const seenTasks = new Set<string>();
  for (const plan of plans) {
    for (const task of plan.tasks) {
      const key = `${plan.id}:${task.id}`;
      const headline = cleanTaskHeadline(task);
      const role = readableLabel(task.role);
      if (headline) planTaskLabels[key] = headline;
      if (role) planTaskRoles[key] = role;
      if (task.sessionId) {
        sessionTaskIds[task.sessionId] = task.id;
        if (headline) sessionTaskLabels[task.sessionId] = headline;
        if (role) sessionRoles[task.sessionId] = role;
      }
      // A bare task ID is only a reliable lookup within one plan.
      if (seenTasks.has(task.id)) delete taskLabels[task.id];
      else if (headline) taskLabels[task.id] = headline;
      seenTasks.add(task.id);
    }
  }
  return { planTaskLabels, planTaskRoles, sessionTaskLabels, sessionTaskIds, sessionRoles, taskLabels };
}

export function resolveAgentLabel(lookups: AgentLabelLookups, endpoint: {
  sessionId?: string | null;
  taskId?: string | null;
  planId?: string | null;
  role?: string | null;
  peer?: boolean;
  communication?: boolean;
}): string {
  const { sessionId, planId } = endpoint;
  const taskId = endpoint.taskId || (sessionId && lookups.sessionTaskIds?.[sessionId]);
  const title = sessionId && readableLabel(lookups.sessionTitles?.[sessionId]);
  if (sessionId && sessionId === lookups.mainSessionId) {
    return endpoint.communication ? "主 Agent" : title || "主 Agent";
  }
  const key = planId && taskId && `${planId}:${taskId}`;
  const headline = title || (key && readableLabel(lookups.planTaskLabels?.[key]))
    || (sessionId && readableLabel(lookups.sessionTaskLabels?.[sessionId]))
    || (taskId && readableLabel(lookups.taskLabels?.[taskId]))
    || (sessionId && readableLabel(lookups.taskLabels?.[sessionId]));
  if (headline) return headline;
  const role = readableLabel(endpoint.role) || (key && readableLabel(lookups.planTaskRoles?.[key]))
    || (sessionId && readableLabel(lookups.sessionRoles?.[sessionId]));
  return role || readableLabel(taskId) || (endpoint.peer ? "同级 Agent" : "协作 Agent");
}
