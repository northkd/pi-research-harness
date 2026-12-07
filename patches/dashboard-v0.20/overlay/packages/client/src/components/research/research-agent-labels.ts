import type { CollaborationPlan } from "./use-research-collaboration.js";
import type { ResearchBlackboardEntry } from "@blackbelt-technology/pi-dashboard-shared/res-workflow.js";
import type { ResearchModelTier } from "@blackbelt-technology/pi-dashboard-shared/research-session.js";

export const modelTierLabel: Record<ResearchModelTier, string> = {
  intelligence: "智力", commander: "指挥", worker: "工人",
};

export const researchQueueWaitReasons: Record<string, string> = {
  capacity: "等待并发槽位",
  dependencies: "等待前置任务",
  "main-agent-not-selected": "待选主会话",
  "research-session-concurrency-limit": "等待并发槽位",
  "research-session-capacity-limit": "等待会话槽位",
  "research-session-resident-limit": "等待常驻名额",
  "research-session-memory-limit": "等待宿主机内存",
  "research-session-resource-budget-unavailable": "等待主机资源",
  "research-collaboration-multi-capacity": "等待 Multi-Agent 槽位",
  "research-collaboration-subagent-capacity": "等待 Subagent 槽位",
  "subagent-capacity": "等待 Subagent 槽位",
};

const RESEARCH_ROLE_LABELS = new Map([
  ["literature", "文献调研"], ["research-literature", "文献调研"],
  ["numerics", "数值计算"], ["research-numerics", "数值计算"],
  ["theory", "理论推导"], ["research-theory", "理论推导"],
  ["critic", "对抗评审"], ["research-critic", "对抗评审"],
  ["validation", "数据验证"], ["design", "方案设计"], ["reviewer", "代码审查"],
  ["worker", "执行器"], ["scout", "快速侦察"], ["researcher", "资料调研"],
  ["hpc-mail-courier", "HPC 邮件"], ["evidence-auditor", "证据审计"], ["research-coordinator", "主控协调"],
  ["research-mainline-supervisor", "主线监督"], ["mainline-supervisor", "主线监督"],
  ["supervisor", "主线监督"], ["research-supervisor", "主线监督"],
]);

export function researchRoleLabel(value?: string | null, fallback?: (role: string) => string): string {
  const role = readableLabel(value);
  if (!role) return "";
  return RESEARCH_ROLE_LABELS.get(role.toLowerCase()) ?? (fallback?.(role) || role);
}

export function isResearchEvidencePath(path: unknown): path is string {
  return typeof path === "string" && path.trim() === path && path.length > 0 && path.length <= 1024
    && !path.startsWith("/") && !path.includes(":") && !path.includes("\\") && !path.includes("\0")
    && !path.split("/").includes("..");
}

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

const generatedBlackboardTitles = {
  report: ["Report", "研究报告"], decision: ["Decision", "研究决策"], communication: ["Conclusion", "研究结论"],
} as const;

export function researchBlackboardTitle(entry: ResearchBlackboardEntry): string {
  const generated = entry.source === "explicit" ? undefined : generatedBlackboardTitles[entry.source];
  if (generated && entry.title === `${generated[0]} from ${entry.authorRole}`) return `${generated[1]} · ${researchRoleLabel(entry.authorRole)}`;
  return readableLabel(entry.title) || "研究记录";
}

type LabelMap = Readonly<Record<string, string>>;

export function cleanTaskHeadline(task: { task?: string | null; sessionId?: string | null }, sessionTitles?: LabelMap): string {
  const linked = task.sessionId && readableLabel(sessionTitles?.[task.sessionId]);
  if (linked) return linked;
  const text = (task.task ?? "").trim().replace(/^(?:(?:任务名|会话名建议|目标|科研补缺|科研首次全程分析)\s*[：:]\s*)+/, "");
  const first = text.split(/[。！？\n]|\.\s/, 1)[0] ?? "";
  return readableLabel(first.replace(/[（(]\s*mp-\d+\s*[）)]/gi, "").replace(/\s+/g, " "));
}

export function stripCommonTaskPrefix(titles: readonly string[], projectFolder = ""): Map<string, string> {
  const folder = projectFolder.trim();
  const displayTitles = new Map<string, string>();
  const groups = new Map<string, { title: string; suffix: string }[]>();
  for (const rawTitle of new Set(titles)) {
    displayTitles.set(rawTitle, rawTitle);
    const title = rawTitle.trim();
    const afterFolder = folder && title.startsWith(folder) ? title.slice(folder.length) : "";
    const folderSeparator = /^(?:\s*[|｜：:—]|\s+-\s+)/.exec(afterFolder);
    if (afterFolder && (folderSeparator || /^\s/.test(afterFolder) || /\p{Script=Han}$/u.test(folder))) {
      const suffix = afterFolder.slice(folderSeparator?.[0].length ?? 0).trim();
      if (suffix) {
        displayTitles.set(rawTitle, suffix);
        continue;
      }
    }
    const separator = /[|｜：:—]|\s+-\s+/.exec(title);
    if (!separator || separator.index === 0) continue;
    const prefix = title.slice(0, separator.index).trim();
    const suffix = title.slice(separator.index + separator[0].length).trim();
    if (!suffix) continue;
    const group = groups.get(prefix) ?? [];
    group.push({ title: rawTitle, suffix });
    groups.set(prefix, group);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (const { title, suffix } of group) displayTitles.set(title, suffix);
  }
  return displayTitles;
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
  return researchRoleLabel(role) || readableLabel(taskId) || (endpoint.peer ? "同级 Agent" : "协作 Agent");
}
