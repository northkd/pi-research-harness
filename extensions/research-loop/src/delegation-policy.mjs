/**
 * Dynamic delegation policy for research workbench and standalone sessions.
 *
 * Capabilities are derived only from the tools Pi reports as active for the
 * current prompt (event.systemPromptOptions.selectedTools). The module never
 * assumes a package or an agent name is installed. It only adds prompt guidance
 * and a bounded context nudge; it never blocks a direct tool.
 */

import { readFileSync } from 'node:fs';
import { getActiveRouterDecision, getRouterSessionState } from './dispatch-router-state.mjs';

// Load the release policy once so prompt turns share its exact priority chains.
const MODEL_POLICY = JSON.parse(readFileSync(new URL('../model-policy.json', import.meta.url), 'utf8'));
export function tierModelCandidates(tier) {
  const policy = MODEL_POLICY.tiers[tier];
  return [...new Set([...policy.models, ...(policy.fallbackChain ?? [])])];
}
const MODEL_ORDERS = Object.fromEntries(['worker', 'commander', 'intelligence'].map(tier => [
  tier,
  [...MODEL_POLICY.tiers[tier].models, ...(MODEL_POLICY.tiers[tier].fallbackChain ?? [])].join(' -> '),
]));

const object = value => !!value && typeof value === 'object' && !Array.isArray(value);

function selectedToolList(selectedTools) {
  if (!Array.isArray(selectedTools)) return null;
  return selectedTools
    .filter(name => typeof name === 'string' && name.trim())
    .map(name => name.trim());
}

/**
 * Detect the delegation families actually present in the active tool loadout.
 * Unknown or absent metadata is reported as unknown rather than guessed.
 */
export function detectDelegationTools(selectedTools) {
  const names = selectedToolList(selectedTools);
  if (!names) {
    return {
      known: false, available: false, families: [], selectedTools: [],
      piSubagents: false, tintinAgent: false, tintinWorkflow: false,
      enableOnly: false, researchSession: false, researchDispatch: false,
    };
  }
  const has = name => names.includes(name);
  const piSubagents = has('subagent') || has('subagent_fanout');
  const tintinAgent = has('Agent');
  const tintinWorkflow = has('SubagentWorkflow');
  const researchSession = has('research_session');
  const researchDispatch = has('research_dispatch');
  const families = [];
  if (piSubagents) families.push('pi-subagents');
  if (tintinAgent) families.push('tintinweb-agent');
  if (tintinWorkflow) families.push('tintinweb-workflow');
  if (researchSession) families.push('research-session');
  if (researchDispatch) families.push('research-dispatch');
  const enableOnly = families.length === 0 && has('subagents_enable');
  return {
    known: true,
    available: piSubagents || tintinAgent || tintinWorkflow || researchSession || researchDispatch,
    families,
    selectedTools: names,
    piSubagents,
    tintinAgent,
    tintinWorkflow,
    enableOnly,
    researchSession,
    researchDispatch,
  };
}

function restrictionState(noDelegate, readOnly, exportLimited) {
  // Read-only is a delegation constraint, not a delegation prohibition.
  return { noDelegate, readOnly, exportLimited, blocked: noDelegate || exportLimited };
}

function normalizeRestrictions(value) {
  if (typeof value === 'string') return detectDelegationRestrictions(value);
  if (!object(value)) return restrictionState(false, false, false);
  return restrictionState(value.noDelegate === true, value.readOnly === true, value.exportLimited === true);
}

/** Quoted examples, fenced diagnostics and field values are not permission instructions. */
function instructionClauses(text) {
  const value = typeof text === 'string' ? text : '';
  return value
    .replace(/```[^\n]*\n[\s\S]*?(?:```|$)|~~~[^\n]*\n[\s\S]*?(?:~~~|$)/g, '\n')
    .replace(/^\s*>.*$/gm, '')
    .replace(/`[^`\n]*`|"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|(?<![\p{L}\p{N}])'[^'\n]*'/gu, ' OBJECT ')
    .replace(/^\s*(?:[-*+]\s+|\d+[.)、]\s+)/gm, '')
    .split(/[\n。！!；;，,]+|\.(?=\s|$)/)
    .map(clause => clause.trim().replace(/^(?:constraints?|restrictions?|permissions?|mode|要求|约束|限制|权限|模式)\s*[:：]\s*/i, '').replace(/^please\s+/i, ''))
    .filter(clause => clause && !/^(?:readOnly|noDelegate|exportLimited)\s*[:=]/i.test(clause));
}

/** Object-specific preservation must not become an assignment-wide shell ban. */
function taskReadOnly(text) {
  return instructionClauses(text).some(clause => {
    if (/^(?:read[- ]?only|review[- ]?only)(?:$|[:：]|\s+(?:mode|task|assignment|session|analysis|review|inspection)\b)|^plan mode\b/i.test(clause)
      || /^(?:(?:this|the|entire|whole|current)\s+)*(?:task|assignment|session|work|project)\s+(?:is|remains?|stays?|(?:must|should|shall)\s+(?:be|remain))\s+(?:strictly\s+)?(?:read[- ]?only|review[- ]?only)\b/i.test(clause)
      || /^(?:this is (?:a|an)\s+|(?:you (?:must|should) )?keep (?:this|the) (?:task|assignment|session)\s+)(?:read[- ]?only|review[- ]?only)\b/i.test(clause)
      || /^(?:(?:you|we)\s+(?:must|should|may|can)\s+)?only\s+(?:review|analy[sz]e|inspect|read)\b/i.test(clause)
      || /^no\s+(?:writes?|edits?|modifications?|changes?)(?:$|\s+(?:allowed|permitted)\b)/i.test(clause)) return true;
    const english = clause.match(/^(?:(?:you|we)\s+)?(?:do not|don't|must not|should not|never|are not allowed to)\s+(?:modify|edit|write|change)(?:\s+or\s+(?:modify|edit|write|change))*\b\s*(.*)$/i);
    // Split only a following action, not an object list such as files or folders in data/.
    const englishTarget = english?.[1].split(/\s+(?:and|or|nor)\s+(?:(?:do not|don't|must not|should not|never)\s+)?(?=(?:run|execute|modify|edit|write|change)\b)/i, 1)[0];
    if (english && /^(?:to\s+)?(?:(?:any|all|the|project|workspace|existing|source)\s+)*(?:files?|anything|everything|project|repository|workspace|code)?(?:\s+at all)?$/i.test(englishTarget)) return true;
    const chinese = clause.replace(/^(?:(?:本|当前|整个|全部)(?:任务|会话|工作|项目)\s*)(?:(?:必须|应当|应|需|须)\s*)?(?:(?:保持|为|是|设为|采用)\s*)?/, '')
      .split(/(?:、|并且|并|且|或者|或|以及)\s*(?:(?:不要|不得|禁止|不允许|不能|不可|严禁)\s*)?(?=(?:运行|执行|修改|编辑|写入|写文件|改动|更改|进行))/, 1)[0].trim();
    return /^(?:(?:只读|仅读)(?:$|[:：]|模式|分析|审查|评审|查看)|只做分析|仅做分析|只审查|仅审查|只评审|仅评审|只查看|仅查看|只分析|仅分析)/.test(chinese)
      || /^(?:不要|不得|禁止|不允许|不能|不可|严禁)\s*(?:修改|编辑|写入|写文件|改动|更改)\s*(?:(?:任何|所有|全部)?(?:项目|工作区)?(?:文件|内容|代码)|任何东西)?$/.test(chinese)
      || /^(?:不要|不得|禁止|不允许|不能|不可|严禁)(?:进行)?(?:任何|所有|全部)?(?:修改|编辑|写入|改动|更改)$/.test(chinese);
  });
}

/**
 * Detect explicit user restrictions in the current prompt. Only task-wide
 * read-only instructions constrain all tools; object protection stays scoped.
 * No-delegate and forbidden export detection intentionally remain unchanged.
 */
export function detectDelegationRestrictions(text) {
  const value = typeof text === 'string' ? text : '';
  const noDelegate = /\b(?:do not|don't|must not|should not|never)\s+(?:(?:use|call|spawn|dispatch|continue|resume|restart|enable)\s+)?(?:(?:a|an|the)\s+)?(?:sub-?agents?|agents?|delegat(?:e|ion|ing)|dispatch(?:ing)?)\b/i.test(value)
    || /\bno\s+(?:sub-?agents?|delegation|delegating|dispatch(?:ing)?)\b/i.test(value)
    || /(?:不要|不得|禁止|别|无需|不需要)\s*(?:(?:再|又|去|继续|恢复|马上|立刻|使用|调用|派发|委派|启用)\s*)*(?:子代理|子智能体|subagent|多智能体|多\s*agent|代理|委派|派发)/i.test(value)
    || /(?:只|仅)(?:能|需|用)?\s*(?:直接|自己)\s*(?:执行|处理|做)/i.test(value);
  const readOnly = taskReadOnly(value);
  const exportLimited = /\b(?:do not|don't|must not|never)\s+(?:send|share|export|upload|forward)\b[^.\n]{0,80}\b(?:external|third[- ]party|outside|model|provider)\b/i.test(value)
    || /\b(?:do not|don't|must not|never)\s+(?:export|share|upload)\s+(?:the\s+)?(?:data|results?|files?|materials?)\b/i.test(value)
    || /\bno\s+(?:external|third[- ]party)\s+(?:model|data|export|sharing)\b/i.test(value)
    || /(?:不要|不得|禁止|不允许|不能|不可)\s*(?:将|把)?[^。\n]{0,30}(?:外发|外传|上传|发送|共享|导出|交给)[^。\n]{0,30}(?:外部|第三方|云端|服务商|模型)/i.test(value)
    || /(?:不要|不得|禁止|不允许|不能|不可)\s*(?:调用|使用)?\s*(?:外部|第三方)\s*(?:模型|服务|API)/i.test(value)
    || /(?:数据|内容|材料)\s*(?:不得|不能|禁止|不可)\s*(?:外发|外传|上传|共享|出境)/i.test(value)
    || /(?:不要|不得|禁止|不允许|不能|不可)\s*(?:外发|外传|上传|导出|共享)/i.test(value);
  return restrictionState(noDelegate, readOnly, exportLimited);
}

/** Explicit permission to resume delegation, editing or external-model export. */
function detectDelegationResume(text, current) {
  // A diagnostic quotation, false field or negated permission never grants access.
  const value = instructionClauses(text)
    .map(clause => clause.replace(/^(?:本|当前|整个|全部)(?:任务|会话|工作|项目)\s*/, ''))
    .filter(clause =>
    /^(?:you (?:may|can)\b|ok(?:ay)? to\b|go ahead and\b|feel free to\b|(?:delegation|sub-?agents?|external|third[- ]party)\b|(?:resume|restart|continue|enable)\s+delegation\b|delegate\s+again\b|(?:use|call|spawn|dispatch)\s+(?:(?:a|the)\s+)?sub-?agents?\b|read[- ]?write\b|可以|允许|同意|恢复|继续|尽管|使用子代理|调用子代理|派发子代理|委派子代理|启用子代理)/i.test(clause)
    && !/\b(?:not|never|cannot|can't|no|if|unless|example|diagnostic)\b|[?？()（）]|不(?:允许|得|能|可|要)|禁止|严禁|吗|示例|诊断/i.test(clause)
  ).join('\n');
  const delegation = !current.noDelegate && (
    /\b(?:you may|you can|ok(?:ay)? to|go ahead and|feel free to)\s+(?:now\s+)?(?:delegate|use\s+(?:a\s+)?sub-?agents?|spawn\s+(?:a\s+)?sub-?agents?)\b/i.test(value)
    || /\b(?:delegation|sub-?agents?)\s+(?:is|are)\s+(?:allowed|enabled|permitted|ok(?:ay)?)\b/i.test(value)
    || /\b(?:resume|restart|continue|enable)\s+delegation\b/i.test(value)
    || /\bdelegate\s+again\b/i.test(value)
    || /\b(?:use|call|spawn|dispatch)\s+(?:a\s+|the\s+)?sub-?agents?\b/i.test(value)
    || /(?:可以|允许|同意|恢复|继续|尽管)\s*(?:使用|调用|派发|委派|启用)?\s*(?:子代理|子智能体|subagent|多智能体|多\s*agent|委派|派发)/i.test(value)
    || /(?:使用|调用|派发|委派|启用)\s*(?:子代理|子智能体|subagent|多智能体|多\s*agent)/i.test(value)
  );
  const readOnly = !current.readOnly && (
    /\b(?:you may|you can|ok(?:ay)? to|go ahead and|feel free to)\s+(?:now\s+)?(?:modify|edit|write|change)\b/i.test(value)
    || /\bread[- ]?write\s+(?:is\s+)?(?:allowed|enabled|ok)\b/i.test(value)
    || /(?:可以|允许|同意|恢复|继续)\s*(?:修改|编辑|写入|写文件|改动)/i.test(value)
  );
  const exportAllowed = !current.exportLimited && (
    /\b(?:you may|you can|ok(?:ay)? to|go ahead and|feel free to)\s+(?:now\s+)?(?:send|share|export|upload)\b[^.\n]{0,40}\b(?:external|third[- ]party|model|provider)\b/i.test(value)
    || /\b(?:external|third[- ]party)\s+(?:model|data|export|sharing)\s+(?:is|are)\s+(?:allowed|enabled|permitted|ok)\b/i.test(value)
    || /(?:可以|允许|同意|恢复|继续|尽管)\s*(?:外发|外传|调用外部模型|使用外部模型)/i.test(value)
    || /(?:可以|允许|同意|恢复|继续|尽管)\s*(?:将|把)?[^。\n]{0,30}(?:上传|发送|共享|导出)[^。\n]{0,30}(?:外部|第三方|云端|模型)/i.test(value)
  );
  return { delegation, readOnly, export: exportAllowed };
}

/**
 * Shared restriction update: neutral follow-ups preserve previous restrictions.
 * Only an explicit user permission clears the corresponding flag.
 */
export function mergeDelegationRestrictions(previous, text, { allowResume = true } = {}) {
  const prior = normalizeRestrictions(previous);
  const current = detectDelegationRestrictions(text);
  const resume = allowResume ? detectDelegationResume(text, current) : {};
  return restrictionState(
    resume.delegation ? false : prior.noDelegate || current.noDelegate,
    resume.readOnly ? false : prior.readOnly || current.readOnly,
    resume.export ? false : prior.exportLimited || current.exportLimited,
  );
}

const TARGET_EXPORT = /^(?:(?:do not|don't|must not|never)\s+(?:export|share|upload|send|forward)\s+(?:this\b|that\b|the temporary\b|OBJECT\b)|(?:不要|不得|禁止|不允许|不能|不可|别)\s*(?:导出|外发|外传|上传|发送|共享)\s*(?:这|那|临时|OBJECT\b))/i;

export function detectRouterRuleRestrictions(rawText) {
  const clauses = instructionClauses(rawText).flatMap(clause => clause.split(
    /\s+(?:and|but)\s+(?=do not|don't|must not|never|no\b)|(?:并且|而且|同时|也|且)\s*(?=不要|不得|禁止|不允许|不能|不可|别)/i,
  ));
  const sessionText = clauses.filter(clause => !TARGET_EXPORT.test(clause));
  const targetOnly = sessionText.length !== clauses.length;
  const text = targetOnly ? sessionText.join('\n') : rawText;
  const current = detectDelegationRestrictions(rawText);
  if (targetOnly) current.exportLimited = detectDelegationRestrictions(text).exportLimited;
  const sessionWide = current.noDelegate || current.readOnly || current.exportLimited;
  return {
    noDelegate: current.noDelegate,
    readOnly: current.readOnly,
    exportLimited: current.exportLimited || (targetOnly && !sessionWide),
    scope: sessionWide ? 'session_wide' : targetOnly ? 'target_only' : 'none',
    resume: detectDelegationResume(text, current),
  };
}

function mergeClassifiedRestrictions(previous, current, allowResume) {
  const prior = normalizeRestrictions(previous);
  const wide = current.scope === 'session_wide';
  const resume = allowResume ? current.resume : undefined;
  return restrictionState(
    (wide && current.noDelegate === true) || (prior.noDelegate && resume?.delegation !== true),
    (wide && current.readOnly === true) || (prior.readOnly && resume?.readOnly !== true),
    (wide && current.exportLimited === true) || (prior.exportLimited && resume?.export !== true),
  );
}

export function mergeRouterRestrictions(previous, routerDecision, rawText, { allowResume = true } = {}) {
  if (!routerDecision?.restrictions) return mergeDelegationRestrictions(previous, rawText, { allowResume });
  const rule = detectRouterRuleRestrictions(rawText);
  const model = routerDecision.restrictions;
  const current = routerDecision.providerChannel === 'fallback-rule'
    ? rule
    : {
      ...model,
      noDelegate: model.noDelegate === true && rule.noDelegate === true,
      readOnly: model.readOnly === true && rule.readOnly === true,
      exportLimited: model.exportLimited === true && rule.exportLimited === true,
      scope: model.scope === 'session_wide' && rule.scope === 'session_wide'
        ? 'session_wide'
        : model.scope === 'target_only' || rule.scope === 'target_only'
          ? 'target_only'
          : 'none',
    };
  return mergeClassifiedRestrictions(previous, current, allowResume);
}

/** Startup/sendUserMessage prompts can tighten, never impersonate a human permission update. */
export function mergeDelegationEventRestrictions(previous, event, input = false, ctx) {
  if (!input && event?.messageType === 'custom') return normalizeRestrictions(previous);
  const text = input ? event?.text : event?.prompt;
  if (typeof text !== 'string') return normalizeRestrictions(previous);
  const router = getRouterSessionState(ctx?.sessionManager?.getSessionId?.());
  if (input && router?.pendingInput?.text === text && router.pendingInput.source === event.source) {
    // The start hook will resolve this idle input before tools run.
    return normalizeRestrictions(previous);
  }
  if (!input && router?.turn?.decision) {
    return mergeRouterRestrictions(previous, router.turn.decision, text, { allowResume: router.turn.allowResume === true });
  }
  // This exact generated envelope may arrive through the ordinary RPC input path.
  // Recognizing it can only withhold a permission relaxation, never remove a limit.
  const startup = text.startsWith('You are a research collaborator in a fresh Pi session joined to the confirmed research workbench.');
  // Only interactive input can relax a restriction.
  const allowResume = input && !startup && event?.source === 'interactive';
  if (router && input && event.streamingBehavior && !startup) {
    return mergeClassifiedRestrictions(previous, detectRouterRuleRestrictions(text), allowResume);
  }
  return mergeDelegationRestrictions(previous, text, { allowResume });
}

/** Explicit opt-outs disable advice; child status alone is not an opt-out. */
export function delegationPolicyDisabled(env = process.env) {
  const value = env ?? {};
  if (value.PI_RESEARCH_DISABLE_DELEGATION === '1') return true;
  return /^(?:0|off|false|no|disabled)$/i.test(String(value.PI_RESEARCH_DELEGATION_POLICY ?? ''));
}

function familySummary(caps) {
  const labels = [];
  for (const tool of ['subagent_fanout', 'subagent']) {
    if (caps.selectedTools.includes(tool)) labels.push(`pi-subagents \`${tool}\``);
  }
  if (caps.tintinAgent) labels.push('@tintinweb `Agent`');
  if (caps.tintinWorkflow) labels.push('@tintinweb `SubagentWorkflow`');
  if (caps.researchSession) labels.push('`research_session`');
  if (caps.researchDispatch) labels.push('`research_dispatch`');
  return labels.join(', ');
}

function batchGuidance(caps) {
  const lines = [];
  if (caps.selectedTools.includes('subagent_fanout')) {
    lines.push('- Batch-First: for two or more independent files, directories, logs, scripts or review angles, default to one subagent_fanout({ role: "scout", tasks: ["Inspect A", "Inspect B"] }) call with the appropriate shared role. It selects the tier model and adapts concurrency to memory and caller type.');
  }
  if (caps.selectedTools.includes('subagent')) lines.push('- Native subagent({ workflow: "parallel", args: { tasks: [{ agent: "scout", task: "Inspect A" }, { agent: "reviewer", task: "Review B" }] }, async: true }) supports mixed roles.');
  lines.push('- Substantive code edits automatically trigger a background read-only reviewer at settlement. An explicit review dispatched after the last edit covers those changes.');
  return lines;
}

function routingGuidance(caps) {
  const research = caps.researchSession || caps.researchDispatch;
  const lines = research ? [
    'Joined res-workflow routing: use the full catalog of research-* roles, utility pi-subagents and agy-advisor according to the available tools.',
    '- Reserve research-* roles and formal Multi-Agent work for scientific hypotheses, theory, literature synthesis and critic work. Use research_dispatch action=plan when available for the confirmed scientific task graph.',
    '- Offload engineering, repository search, historical table/log lookup, plotting checks, diff review and independent verification to utility pi-subagents freely whenever helpful. Declaring research_dispatch action=atomic only skips nested Multi-Agent plans; an atomic branch should still use utility subagents (`scout`, `worker`, `reviewer`, `evidence-auditor`) directly without waiting or self-restricting.',
  ] : [
    'Standalone / non-research routing: primarily choose the seven utility pi-subagents scout, researcher, reviewer, evidence-auditor, worker, oracle and delegate. Use agy-advisor on demand. Use research-* scientific roles only when explicitly requested.',
  ];
  if (caps.piSubagents) lines.push(
    '- Judge scope proactively: unknown multi-directory or log searches go to parallel scout tasks, post-edit diff/compliance checks to reviewer, isolated build/fix work to worker, external lookup to researcher, difficult evidence verification to evidence-auditor, plan consistency to oracle and bounded general work to delegate. Never hold back subagent calls due to file count or read-count thresholds.',
    '- For native subagent calls, pass an explicit top-level model dynamically for each utility role.',
    `- Worker order: ${MODEL_ORDERS.worker}. Exhaust the Flash pool before Terra, then use the policy fallback chain.`,
    `- Commander order: ${MODEL_ORDERS.commander}. When quota is exhausted, switch directly to the next model in this order.`,
    `- Intelligence order: ${MODEL_ORDERS.intelligence}. Escalate to the next reasoning level when unsolved or higher reasoning is required. Routine scout/researcher/worker/delegate work uses worker quota, review/oracle work uses commander quota, and difficult evidence/root-cause work uses intelligence quota.`,
    '- agy-advisor discovers live agy models and effort levels, then obtains user confirmation of the exact model + effort before executing agy or agy-subagent. A child routes that question through contact_supervisor to the parent ask_user UI. Retain workspace read-only and export restrictions.',
  );
  return lines;
}

/**
 * Build compact, schema-accurate guidance for the active delegation tools.
 * Subagent guidance is never restricted or gated behind read-count thresholds.
 */
export function buildDelegationGuidance({ selectedTools, restrictions, env, routerDecision } = {}) {
  const restriction = normalizeRestrictions(restrictions);
  const rawCaps = detectDelegationTools(selectedTools);
  if (!rawCaps.known) return '';
  const hasSubagents = rawCaps.piSubagents || rawCaps.tintinAgent || rawCaps.tintinWorkflow || rawCaps.enableOnly;
  const restrictResearchDispatch = delegationPolicyDisabled(env) || restriction.blocked;
  const caps = restrictResearchDispatch
    ? detectDelegationTools(rawCaps.selectedTools.filter(name => name !== 'research_session' && name !== 'research_dispatch'))
    : rawCaps;
  if (!caps.available) {
    if (!caps.enableOnly) return '';
    return [
      '【Dynamic delegation policy】',
      '`subagents_enable` is active, so pi-subagents is installed but the `subagent` tool is not in the current tool list.',
      'Call `subagents_enable` when subagents are needed, then use the `subagent` schema shown in the next prompt.',
    ].join('\n');
  }
  if (!hasSubagents && restrictResearchDispatch) return '';

  const lines = [
    '【Dynamic delegation policy (verified against the active tool loadout)】',
    `Active delegation tools: ${familySummary(caps)}.`,
    'Be proactive: call subagents directly whenever parallel search, engineering, verification, or independent review is helpful — never wait for a bulk-read threshold.',
    'Route work deliberately:',
    '- Delegate bulk or independent work: multi-file exploration, long logs or papers, independent batch analysis, source comparisons, isolated engineering, or a second independent check.',
    `- Direct work is optional for a trivial single lookup${restriction.readOnly ? ' or a small read-only inspection' : ' or a small edit'}, never a restriction against calling subagents when helpful.`,
    ...routingGuidance(caps),
    'Verified call shapes (use only the tools listed above; omit examples for absent families):',
  ];
  if (restriction.readOnly) {
    lines.push('READ-ONLY MODE: delegate only read-only analysis. Tell each child: do not edit or write files, do not mutate state, do not install packages, and do not run state-changing commands. Return findings and evidence paths only.');
  }
  if (caps.piSubagents) lines.push(...batchGuidance(caps));
  if (caps.selectedTools.includes('subagent')) {
    lines.push(`  subagent({ agent: "scout", task: "Answer <bounded question>. Return a short conclusion and evidence paths only.", model: ${JSON.stringify(MODEL_POLICY.tiers.worker.models[0])}, async: true, options: { context: "fresh" } })`);
  }
  if (caps.tintinAgent) {
    lines.push('  Agent({ subagent_type: "Explore", prompt: "Answer <bounded question>. Return a short conclusion and evidence paths only.", description: "Explore <area>", run_in_background: true })');
  }
  if (caps.tintinWorkflow) {
    lines.push('  SubagentWorkflow({ scriptPath: "<existing-workflow>.js", args: { target: "<path>" } })');
  }
  const planning = routerDecision?.requirePlanGate === false
    ? 'For the current direct task, start work once verified status shows zero declared tasks.'
    : 'Managed collaborators must declare a plan or an indivisible-task reason before bulk work.';
  lines.push(
    'Guidelines:',
    ...(caps.selectedTools.includes('subagent') ? ['- For pi-subagents, put `agent`, `task` and `model` at the top level and other controls under `options`; do not use the old `subagent(agentName, prompt)` form. Check the actual agent/workflow list before naming one.'] : []),
    '- Give each child a bounded question, expected output, and evidence paths. Never ask a child to run model training/serving or other unauthorized model work.',
    '- Keep the lead context small: request a short conclusion plus file paths, then verify key claims yourself; do not import full child transcripts or dumps.',
    '- Subagents (`subagent_fanout`, `subagent`, `Agent`, `SubagentWorkflow`) are unrestricted across all harness modes. Collaborators may also recursively delegate separable scientific work inside the same owner, workspace, charter and permission scope.',
    `- Use read/grep/find/ls for planning and verification. ${planning} Coordinators wait for child receipts before completion.${restriction.readOnly ? ' In read-only mode, use only read-only commands and do not modify files.' : ''}`,
  );
  if (caps.researchSession) {
    lines.push('- `research_session` is active for independent Pi processes with real parent links. Supply tasks when a collaborator receives several jobs; the server automatically dispatches that structured list.');
  }
  if (caps.researchDispatch) lines.push(
    '- The lead submits the initial decomposition through `research_dispatch` action=plan. The tool handles confirmation when configured. Branch owners autonomously plan their subsequent children inside the approved scope.',
    '- `research_dispatch` action=plan executes an already decomposed DAG, enforces dependencies and concurrency, and records child reports. Use stable planId on retries. When Plan-First applies to an indivisible task, record atomic with a reason.',
    '- Default dispatch replies are bounded summaries. Read selected evidence with status view=detail and planId/taskId; follow nextOffset for additional pages. Detailed child logs stay in child sessions/files. Wait for completion notifications; do not poll or re-run delegated work in the lead context.',
    '- Formal parent/child messages and direct-session reports use `research_communication`. Reply to exact request IDs; ack handled non-request messages. Keep only short findings and evidence references in parent contexts. Do not implement ad-hoc shell forwarding or file watchers.',
  );
  return lines.join('\n');
}

export function buildRouterGuidance(decision) {
  if (!decision) return '';
  return [
    '【科研任务路由】',
    `本轮推荐路径为 ${decision.route}，协作方式为 ${decision.topology}。请在已验证的任务范围和权限内执行。`,
    ...(decision.requirePlanGate === false ? ['没有已声明的子任务时，直接执行即可，无需填写 atomic。'] : []),
    '工程任务可用 scout 搜索、worker 执行、reviewer 或 evidence-auditor 复核。科研任务可用 research-literature 查证、research-theory 推导、research-numerics 验证、research-critic 审查。',
    '系统鼓励把科研任务细分后提交到 Multi-Agent 队列，容量不足时可以安心排队。任务间存在共享接口、参数约定、交叉复核或向下游排队任务交接时，请在 tasks[] 中填写简洁的 commHint 指引同伴直接协作。',
    '同一已验证工作流内的 Agent 可跨计划自由通信。用 research_communication publish_finding 及时写入重要结论和中间发现，用 blackboard 查阅共享研究黑板。若后续 Plan 质疑旧黑板条目（intent="challenge" / disputes），请优先核查原始 evidence[] 文件或派发独立复核，核实后用 publish_finding(..., supersedes="<旧条目ID>") 发布修订结论，避免旧结论继续流入后续 Plan，无需唤醒已退出旧工人。',
    ...(decision.restrictions?.scope === 'target_only' ? ['按用户原话保留对指定目标的限制。'] : []),
  ].join('\n');
}

export const SUBAGENT_ROUTING_ADDENDUM_START = '<!-- pi-subagent-routing:start -->';
export const SUBAGENT_ROUTING_ADDENDUM_END = '<!-- pi-subagent-routing:end -->';

export function courierRoutingCall(hasFanout) {
  if (hasFanout) return 'subagent_fanout({ role: "hpc-mail-courier", tasks: ["<transport-only mail.py operation>"] })';
  return 'subagent({ agent: "hpc-mail-courier", task: "<transport-only mail.py operation>", model: '
    + JSON.stringify(tierModelCandidates('worker')[0]) + ', async: true, options: { context: "fresh" } })';
}

function stripSubagentAddendum(text) {
  if (typeof text !== 'string' || !text) return '';
  const start = text.indexOf(SUBAGENT_ROUTING_ADDENDUM_START);
  if (start < 0) return text;
  const end = text.indexOf(SUBAGENT_ROUTING_ADDENDUM_END, start);
  if (end < 0) return text;
  const before = text.slice(0, start).trimEnd();
  const after = text.slice(end + SUBAGENT_ROUTING_ADDENDUM_END.length).trimStart();
  return [before, after].filter(Boolean).join('\n\n');
}

/**
 * Compact front-loaded routing block injected into `<addendum>` (ahead of
 * project_context and the large skills catalog) whenever `subagent` is active.
 */
export function buildSubagentRoutingAddendum({ selectedTools, restrictions, routerDecision } = {}) {
  const caps = detectDelegationTools(selectedTools);
  const routerGuidance = buildRouterGuidance(routerDecision);
  if (!caps.piSubagents) return routerGuidance
    ? [SUBAGENT_ROUTING_ADDENDUM_START, routerGuidance, SUBAGENT_ROUTING_ADDENDUM_END].join('\n') : '';
  const restriction = normalizeRestrictions(restrictions);
  const workerModel = MODEL_POLICY.tiers.worker.models[0];
  const commanderModel = MODEL_POLICY.tiers.commander.models[0];
  const intelligenceModel = MODEL_POLICY.tiers.intelligence.models[0];
  const research = caps.researchSession || caps.researchDispatch;
  const lines = [
    SUBAGENT_ROUTING_ADDENDUM_START,
    ...(routerGuidance ? [routerGuidance] : []),
    '【Priority Subagent Dispatch Triggers (active in this session)】',
    ...batchGuidance(caps),
  ];
  const courierCall = courierRoutingCall(caps.selectedTools.includes('subagent_fanout'));
  lines.push(`- Harness-enforced hpc-mail mailbox transport runs through \`${courierCall}\`. The courier handles send/receive only with zero analysis. Keep interpretation and reply drafting in the parent.`);
  if (caps.selectedTools.includes('subagent')) lines.push(
    research
      ? '- `research_dispatch` (formal scientific DAG) and `subagent` (fast utility specialists) are complementary, never mutually exclusive. Having an active Multi-Agent plan or `atomic` branch does NOT replace calling utility `subagent` roles.'
      : '- Proactively offload recon, isolated engineering, and independent verification to utility `subagent` roles instead of doing everything serially in the lead context.',
    `- Multi-file / cross-directory / log / table recon -> \`subagent({ agent: "scout", task: "...", model: ${JSON.stringify(workerModel)}, async: true, options: { context: "fresh" } })\`.`,
    restriction.readOnly
      ? `- Independent read-only audit / diff review -> \`subagent({ agent: "reviewer", task: "Read-only review...", model: ${JSON.stringify(commanderModel)}, async: true, options: { context: "fresh" } })\` or \`evidence-auditor\` (${intelligenceModel}). Do NOT ask children to modify files.`
      : `- Isolated script build, regression run, or targeted fix -> \`subagent({ agent: "worker", task: "...", model: ${JSON.stringify(workerModel)}, async: true, options: { context: "fresh" } })\`.`,
    ...(restriction.readOnly ? [] : [
      `- After editing core code or before acceptance -> dispatch \`subagent({ agent: "reviewer", task: "...", model: ${JSON.stringify(commanderModel)}, async: true, options: { context: "fresh" } })\` for independent diff/contract review, or \`evidence-auditor\` (${intelligenceModel}) for claim-to-evidence audit.`,
    ]),
    '- Pass an explicit top-level `model` on native subagent calls. Never hold back `subagent` calls due to file count or read-count thresholds.',
  );
  lines.push(SUBAGENT_ROUTING_ADDENDUM_END);
  return lines.join('\n');
}

/**
 * Delegation policy registration hook.
 * The 6-bulk-read threshold counter and mid-turn nudge have been removed:
 * subagent invocation is never gated or delayed by read-count thresholds.
 * Instead, when `subagent` is active in `selectedTools`, front-load a concise
 * routing trigger block into `<addendum>` before project_context and skills.
 */
export function registerDelegationPolicy(pi, _options = {}) {
  if (!pi || typeof pi.on !== 'function') return () => {};
  const restrictionsBySession = new Map();
  const keyFor = ctx => {
    const id = ctx?.sessionManager?.getSessionId?.();
    return typeof id === 'string' && id ? id : '__default__';
  };
  const update = (ctx, event, input) => {
    const key = keyFor(ctx);
    const next = mergeDelegationEventRestrictions(restrictionsBySession.get(key), event, input, ctx);
    if (!restrictionsBySession.has(key) && restrictionsBySession.size >= 64) {
      restrictionsBySession.delete(restrictionsBySession.keys().next().value);
    }
    restrictionsBySession.set(key, next);
    return next;
  };
  const unsubInput = pi.on('input', (event, ctx) => {
    update(ctx, event, true);
  });
  const unsubStart = pi.on('before_agent_start', (event, ctx) => {
    const restrictions = update(ctx, event, false);
    const opts = event?.systemPromptOptions;
    if (!opts || typeof opts !== 'object') return undefined;
    const base = stripSubagentAddendum(opts.appendSystemPrompt ?? '');
    const block = buildSubagentRoutingAddendum({
      selectedTools: opts.selectedTools, restrictions, routerDecision: getActiveRouterDecision(keyFor(ctx)),
    });
    opts.appendSystemPrompt = block ? (base ? `${base}\n\n${block}` : block) : base;
    return undefined;
  });
  return () => {
    if (typeof unsubInput === 'function') unsubInput();
    if (typeof unsubStart === 'function') unsubStart();
    restrictionsBySession.clear();
  };
}
