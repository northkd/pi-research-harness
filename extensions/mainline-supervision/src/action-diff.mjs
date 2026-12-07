/**
 * Pure ESM, deterministic 0-token Objective Action Diff, Stop-Intent, and
 * Tunnel-Vision Detector for Research Mainline & Progress Supervision.
 */
import path from 'node:path';

const MAX_PROMPT_EXCERPT = 800;
const MAX_ASSISTANT_SUMMARY = 600;
const MAX_CMD_SUMMARY = 160;
const MAX_ERROR_SIG = 160;
const MAX_PLANS = 16;
const MAX_COMMANDS = 16;
const MAX_FILES = 32;
const MAX_RECENT_TURNS = 8;
const TUNNEL_VISION_WINDOW = 4;

const NOTE_EXACT_EN = new Set([
  'todo.md', 'todo.txt',
  'plan.md', 'plan.txt',
  'progress.md', 'progress.txt',
  'note.md', 'note.txt',
  'notes.md', 'notes.txt',
  'summary.md', 'summary.txt',
  'worklog.md', 'worklog.txt',
  'changelog.md', 'changelog.txt',
  'scratchpad.md', 'scratchpad.txt',
  'checklist.md', 'checklist.txt',
]);

const NOTE_PREFIX_EN = /^(?:handoff|memo)[^/]*\.(?:md|txt)$/i;
const NOTE_COMPOUND_EN = /^(?:todo|progress|worklog)(?:[._-](?:list|log|notes?|tracker|update))?\.(?:md|txt)$/i;
const NOTE_ZH = /^(?:研究进度|进度|进度记录|进度追踪|待办|待办事项|工作日志|备忘|备忘录)(?:[._-][^/]*)?\.(?:md|txt)$/;

const SUBAGENT_TOOLS = new Set([
  'subagent',
  'subagent_fanout',
  'subagent_parallel',
  'Agent',
  'SubagentWorkflow',
]);

const SUBAGENT_READ_ACTIONS = new Set([
  'status',
  'list',
  'models',
  'children.list',
  'debug.run',
  'guide',
  'mission.show',
  'mission.list',
]);

const EXEC_TOOLS = new Set([
  'bash',
  'bg_run',
  'bg_delegate',
  'bg_run_pi',
  'ctx_execute',
  'ctx_execute_file',
  'ctx_batch_execute',
]);

const ALWAYS_EXEC_TOOLS = new Set([
  'bg_delegate',
  'bg_run_pi',
  'ctx_execute_file',
]);

const READ_ONLY_CMD_WORDS = new Set([
  'ls', 'cat', 'head', 'tail', 'pwd', 'echo', 'stat', 'wc',
  'find', 'grep', 'rg', 'ps', 'df', 'free', 'whoami', 'date',
]);

const READ_ONLY_GIT_SUBCMDS = new Set(['status', 'log', 'diff']);

const FIND_MUTATING_FLAGS = /(?:^|\s)-(?:exec|execdir|ok|okdir|delete|fls|fprint|fprintf)(?:\s|$)/;

const STOP_INTENT_PREFIX = /^(?:停(?:下|一下|一停|止|住|了|[\s,，。！!？?：:；;]|$)|暂停|先停|停下|先不要|别做了|别继续|不要继续|不用继续|不用做了|先讨论|只回答|仅回答|只讨论|先别动|先别改|先不动手|(?:stop|pause|hold\s+on|hold\s+off)\b)/i;

const STOP_INTENT_CONTAINS = /(?:先不要做开发|先不要执行|先不要改代码|先不要动手|先暂停|先停下来|先停一下|停止推进|暂停推进|暂停研究|停止研究|先只讨论|仅讨论不执行|不要继续推进|不用继续推进|到此为止|先这样吧|\b(?:stop\s+working|pause\s+research|pause\s+everything|stop\s+all\s+work|hold\s+off\s+on\s+(?:executing|running|coding|implementing)|do\s+not\s+execute\s+yet|don't\s+execute\s+yet|discussion\s+only)\b)/i;

export function redactSecrets(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/-----BEGIN [A-Z ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+ PRIVATE KEY-----/g, '[redacted-key]')
    .replace(/(?:Bearer\s+|(?:api[_-]?key|password|passwd|secret|token|authorization)\s*[:=]\s*)\S+/gi, '[redacted]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{12,}|AKIA[0-9A-Z]{16})\b/g, '[redacted]')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function truncate(text, max) {
  if (typeof text !== 'string') return '';
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - 1)) + '…';
}

function normalizeRelPath(rawPath, cwd) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (cwd && typeof cwd === 'string' && path.isAbsolute(trimmed)) {
    const rel = path.relative(path.resolve(cwd), path.resolve(trimmed));
    return rel.split(path.sep).join('/').replace(/^(?:\.\/)+/, '');
  }
  return trimmed.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
}

/**
 * Returns true ONLY for pure progress/plan/note docs or paths under `.pi/`.
 * Substantive research reports, papers, tex, code, scripts, and data files return false.
 */
export function isProgressOrNotePath(relPath) {
  if (typeof relPath !== 'string') return false;
  const normalized = relPath.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
  if (!normalized) return false;
  if (normalized === '.pi' || normalized.startsWith('.pi/') || normalized.includes('/.pi/')) {
    return true;
  }
  const base = path.posix.basename(normalized);
  if (!base) return false;
  const lower = base.toLowerCase();
  if (NOTE_EXACT_EN.has(lower)) return true;
  if (NOTE_PREFIX_EN.test(lower)) return true;
  if (NOTE_COMPOUND_EN.test(lower)) return true;
  if (NOTE_ZH.test(base)) return true;
  return false;
}

/**
 * Splits a shell command into top-level segments (by &&, ||, ;, |, newline)
 * outside quotes and rejects any file output redirection or command substitution.
 */
function parseShellSegments(command) {
  const segments = [];
  let current = '';
  let quote = null; // "'" or '"'
  let escaped = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1] ?? '';

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }

    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }

    if (ch === '\\') {
      current += ch;
      escaped = true;
      continue;
    }

    if (quote === '"') {
      if (ch === '`' || (ch === '$' && next === '(')) {
        return { safe: false, segments: [] };
      }
      current += ch;
      if (ch === '"') quote = null;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }

    // Command substitution outside single quotes can execute arbitrary mutating commands.
    if (ch === '`' || (ch === '$' && next === '(')) {
      return { safe: false, segments: [] };
    }

    // Output redirection detection (allow benign stderr-only 2>&1 and 2>/dev/null).
    if (ch === '>') {
      const prev = i > 0 ? command[i - 1] : '';
      const rest = command.slice(i);
      const isBenignStderr = prev === '2' && (i === 1 || /\s/.test(command[i - 2])) && /^>(?:&1|\/dev\/null)(?:\s|$|[;|&])/.test(rest);
      if (!isBenignStderr) {
        return { safe: false, segments: [] };
      }
      current += ch;
      continue;
    }

    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      segments.push(current.trim());
      current = '';
      i += 1;
      continue;
    }

    if (ch === ';' || ch === '|' || ch === '\n') {
      segments.push(current.trim());
      current = '';
      continue;
    }

    current += ch;
  }

  if (quote !== null) return { safe: false, segments: [] };
  segments.push(current.trim());
  return { safe: true, segments };
}

function isReadOnlySegment(segment) {
  if (!segment) return false;
  const trimmed = segment.trim();
  const tokens = trimmed.split(/\s+/);
  const first = tokens[0];
  if (!first) return false;
  if (first === 'git') {
    let idx = 1;
    while (idx < tokens.length && tokens[idx] === '-C') idx += 2;
    const sub = tokens[idx];
    return typeof sub === 'string' && READ_ONLY_GIT_SUBCMDS.has(sub);
  }
  if (!READ_ONLY_CMD_WORDS.has(first)) return false;
  if (first === 'find' && FIND_MUTATING_FLAGS.test(trimmed)) return false;
  return true;
}

function isReadOnlyShellCommand(command) {
  if (typeof command !== 'string' || !command.trim()) return false;
  const parsed = parseShellSegments(command);
  if (!parsed.safe || parsed.segments.length === 0) return false;
  // Drop a single trailing empty segment only when command ended with trailing whitespace/semicolon? No: reject empty middle/start segments.
  const nonEmpty = parsed.segments.filter((s, idx) => s.length > 0 || idx < parsed.segments.length - 1);
  if (nonEmpty.length === 0) return false;
  return nonEmpty.every(isReadOnlySegment);
}

function extractCommandString(toolName, input) {
  if (!input || typeof input !== 'object') return '';
  if (typeof input.command === 'string') return input.command;
  if (typeof input.cmd === 'string') return input.cmd;
  if (typeof input.code === 'string') return input.code;
  if (toolName === 'ctx_batch_execute' && Array.isArray(input.commands)) {
    return input.commands.map(c => (typeof c === 'string' ? c : (typeof c?.command === 'string' ? c.command : ''))).filter(Boolean).join(' ; ');
  }
  if (typeof input.path === 'string') return `${toolName} ${input.path}`;
  return '';
}

function extractEditPaths(input, cwd) {
  if (!input || typeof input !== 'object') return [];
  const raw = [];
  for (const key of ['path', 'file_path', 'filePath', 'targetPath']) {
    if (typeof input[key] === 'string' && input[key].trim()) raw.push(input[key]);
  }
  if (Array.isArray(input.files)) {
    for (const item of input.files) {
      if (typeof item === 'string' && item.trim()) raw.push(item);
      else if (item && typeof item.path === 'string' && item.path.trim()) raw.push(item.path);
    }
  }
  if (Array.isArray(input.edits)) {
    for (const item of input.edits) {
      if (item && typeof item.path === 'string' && item.path.trim()) raw.push(item.path);
    }
  }
  const seen = new Set();
  const out = [];
  for (const p of raw) {
    const rel = normalizeRelPath(p, cwd);
    if (rel && !seen.has(rel)) {
      seen.add(rel);
      out.push(rel);
    }
  }
  return out;
}

/**
 * Classifies a tool invocation into an objective action category and
 * whether it counts as substantive forward work.
 */
export function classifyToolAction(toolName, input = {}, cwd = '') {
  const name = typeof toolName === 'string' ? toolName.trim() : '';
  const args = input && typeof input === 'object' ? input : {};

  if (name === 'research_dispatch') {
    if (['plan', 'delegate', 'reopen'].includes(args.action)) {
      return { category: 'dispatch', substantive: true };
    }
    return { category: 'read_only', substantive: false };
  }

  if (name === 'research_session') {
    return { category: 'dispatch', substantive: true };
  }

  if (SUBAGENT_TOOLS.has(name)) {
    if (typeof args.action === 'string' && SUBAGENT_READ_ACTIONS.has(args.action)) {
      return { category: 'read_only', substantive: false };
    }
    return { category: 'dispatch', substantive: true };
  }

  if (name === 'ask_user' || name === 'ask_user_question') {
    return { category: 'ask_user', substantive: false };
  }

  if (name === 'write' || name === 'edit' || name === 'multi_edit') {
    const paths = extractEditPaths(args, cwd);
    if (paths.length === 0) {
      return { category: 'code_or_data_edit', substantive: true, path: '' };
    }
    const substantivePaths = paths.filter(p => !isProgressOrNotePath(p));
    if (substantivePaths.length === 0) {
      return {
        category: 'doc_note_edit',
        substantive: false,
        path: paths[0],
        ...(paths.length > 1 ? { paths } : {}),
      };
    }
    return {
      category: 'code_or_data_edit',
      substantive: true,
      path: substantivePaths[0],
      ...(paths.length > 1 ? { paths } : {}),
    };
  }

  if (EXEC_TOOLS.has(name) || /^(?:ssh|slurm)/i.test(name)) {
    const rawCmd = extractCommandString(name, args);
    const cmdSummary = truncate(redactSecrets(rawCmd).replace(/\s+/g, ' ').trim(), MAX_CMD_SUMMARY);

    if (ALWAYS_EXEC_TOOLS.has(name)) {
      return { category: 'exec_cmd', substantive: true, cmdSummary: cmdSummary || name };
    }
    if (name === 'ctx_execute' && typeof args.language === 'string' && !/^(?:sh|bash|zsh|shell)$/i.test(args.language)) {
      return { category: 'exec_cmd', substantive: true, cmdSummary: cmdSummary || `${name}:${args.language}` };
    }
    if (name === 'ctx_batch_execute' && Array.isArray(args.commands)) {
      const cmds = args.commands.map(c => (typeof c === 'string' ? c : (typeof c?.command === 'string' ? c.command : '')));
      const allReadOnly = cmds.length > 0 && cmds.every(isReadOnlyShellCommand);
      if (allReadOnly) {
        return { category: 'read_only_cmd', substantive: false, cmdSummary };
      }
      return { category: 'exec_cmd', substantive: true, cmdSummary: cmdSummary || name };
    }

    if (rawCmd && isReadOnlyShellCommand(rawCmd)) {
      return { category: 'read_only_cmd', substantive: false, cmdSummary };
    }
    return { category: 'exec_cmd', substantive: true, cmdSummary: cmdSummary || name };
  }

  return { category: 'read_only', substantive: false };
}

/**
 * Detects whether the user's latest prompt explicitly asks to stop, pause,
 * hold off, or stay discussion-only. Avoids false positives on conditional
 * continuation prompts (e.g. "继续监控 HPC 如果停了就推进").
 */
export function detectUserStopIntent(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (STOP_INTENT_PREFIX.test(trimmed)) return true;
  if (STOP_INTENT_CONTAINS.test(trimmed)) return true;
  return false;
}

function normalizeErrorSignature(toolName, resultText) {
  const safeTool = String(toolName || 'tool').trim().toLowerCase().slice(0, 48);
  const redacted = redactSecrets(String(resultText ?? ''));
  const firstLine = redacted
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean) ?? 'error';
  const normalized = firstLine
    .toLowerCase()
    .replace(/\b0x[0-9a-f]+\b/g, '<hex>')
    .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\b/g, '<ts>')
    .replace(/:\d+:\d+/g, ':<line>:<col>')
    .replace(/\bline\s+\d+\b/g, 'line <n>')
    .replace(/\/tmp\/[^\s:'"]+/g, '/tmp/<tmp>')
    .replace(/\b\d{4,}\b/g, '<num>')
    .replace(/\s+/g, ' ')
    .trim();
  return truncate(`${safeTool}:${normalized || 'error'}`, MAX_ERROR_SIG);
}

function pushBoundedUnique(list, item, max) {
  if (!item || list.length >= max) return;
  if (!list.includes(item)) list.push(item);
}

function pushBounded(list, item, max) {
  if (!item || list.length >= max) return;
  list.push(item);
}

/**
 * Stateful per-session tracker computing bounded Objective Action Diffs
 * and detecting cross-turn tunnel-vision repeated error loops.
 */
export function createActionDiffTracker(options = {}) {
  const defaultCwd = typeof options.cwd === 'string' ? options.cwd : '';
  let turnSeq = 0;
  let currentTurn = null;
  let lastFinishedDiff = null;
  const recentTurns = [];

  function createEmptyTurn({ prompt = '', isCompletionWake = false } = {}) {
    turnSeq += 1;
    const rawPrompt = typeof prompt === 'string' ? prompt : '';
    const promptExcerpt = truncate(redactSecrets(rawPrompt).trim(), MAX_PROMPT_EXCERPT);
    return {
      turnId: `turn-${turnSeq}`,
      finished: false,
      promptExcerpt,
      isCompletionWake: Boolean(isCompletionWake),
      hadUserStopIntent: !isCompletionWake && detectUserStopIntent(rawPrompt),
      substantiveActions: 0,
      dispatchedPlans: [],
      executedCommands: [],
      modifiedCodeOrDataFiles: [],
      modifiedDocOrNoteFiles: [],
      readOnlyCalls: 0,
      askedUser: false,
      errorCount: 0,
      errorSignatures: new Map(),
      seenCallIds: new Set(),
      lastAssistantSummary: '',
    };
  }

  function ensureTurn() {
    if (!currentTurn || currentTurn.finished) {
      currentTurn = createEmptyTurn();
    }
    return currentTurn;
  }

  function startTurn({ prompt = '', isCompletionWake = false } = {}) {
    currentTurn = createEmptyTurn({ prompt, isCompletionWake });
    lastFinishedDiff = null;
    return {
      turnId: currentTurn.turnId,
      promptExcerpt: currentTurn.promptExcerpt,
      hadUserStopIntent: currentTurn.hadUserStopIntent,
    };
  }

  function applyClassification(turn, toolName, input, cls) {
    if (cls.substantive) turn.substantiveActions += 1;
    switch (cls.category) {
      case 'dispatch': {
        const label = toolName === 'research_dispatch'
          ? `${input?.action ?? 'dispatch'}:${input?.planId ?? 'unnamed'}`
          : `${toolName}:${input?.role ?? input?.agent ?? 'worker'}`;
        pushBoundedUnique(turn.dispatchedPlans, truncate(redactSecrets(label), 120), MAX_PLANS);
        break;
      }
      case 'exec_cmd': {
        pushBounded(turn.executedCommands, cls.cmdSummary || String(toolName || 'exec'), MAX_COMMANDS);
        break;
      }
      case 'code_or_data_edit': {
        const paths = Array.isArray(cls.paths) ? cls.paths : (cls.path ? [cls.path] : []);
        for (const p of paths) {
          if (isProgressOrNotePath(p)) pushBoundedUnique(turn.modifiedDocOrNoteFiles, p, MAX_FILES);
          else pushBoundedUnique(turn.modifiedCodeOrDataFiles, p, MAX_FILES);
        }
        break;
      }
      case 'doc_note_edit': {
        const paths = Array.isArray(cls.paths) ? cls.paths : (cls.path ? [cls.path] : []);
        for (const p of paths) {
          pushBoundedUnique(turn.modifiedDocOrNoteFiles, p, MAX_FILES);
        }
        break;
      }
      case 'ask_user': {
        turn.askedUser = true;
        break;
      }
      case 'read_only':
      case 'read_only_cmd':
      default: {
        turn.readOnlyCalls += 1;
        break;
      }
    }
  }

  function recordToolCall({ toolName, toolCallId, input, cwd } = {}) {
    const turn = ensureTurn();
    if (toolCallId && turn.seenCallIds.has(toolCallId)) {
      return classifyToolAction(toolName, input, cwd ?? defaultCwd);
    }
    if (toolCallId && turn.seenCallIds.size < 512) {
      turn.seenCallIds.add(toolCallId);
    }
    const cls = classifyToolAction(toolName, input, cwd ?? defaultCwd);
    applyClassification(turn, toolName, input, cls);
    return cls;
  }

  function recordToolResult({ toolName, toolCallId, input, isError, resultText, cwd } = {}) {
    const turn = ensureTurn();
    // If recordToolCall was not called for this toolCallId, record its classification now.
    if (toolCallId && !turn.seenCallIds.has(toolCallId)) {
      if (turn.seenCallIds.size < 512) turn.seenCallIds.add(toolCallId);
      const cls = classifyToolAction(toolName, input, cwd ?? defaultCwd);
      applyClassification(turn, toolName, input, cls);
    }
    if (isError === true) {
      turn.errorCount += 1;
      const sig = normalizeErrorSignature(toolName, resultText);
      turn.errorSignatures.set(sig, (turn.errorSignatures.get(sig) ?? 0) + 1);
      return { isError: true, errorSignature: sig };
    }
    return { isError: false, errorSignature: null };
  }

  function setAssistantSummary(assistantText) {
    const turn = ensureTurn();
    if (typeof assistantText === 'string' && assistantText.trim()) {
      turn.lastAssistantSummary = truncate(
        redactSecrets(assistantText).replace(/\s+/g, ' ').trim(),
        MAX_ASSISTANT_SUMMARY,
      );
    }
  }

  function computeTunnelVision(windowTurns) {
    const fileTurnCounts = new Map();
    const errorTurnCounts = new Map();

    for (const item of windowTurns) {
      for (const file of item.modifiedCodeOrDataFiles) {
        fileTurnCounts.set(file, (fileTurnCounts.get(file) ?? 0) + 1);
      }
      for (const sig of item.errorSignatures) {
        errorTurnCounts.set(sig, (errorTurnCounts.get(sig) ?? 0) + 1);
      }
    }

    let topFile = null;
    let topFileCount = 0;
    for (const [file, count] of fileTurnCounts) {
      if (count > topFileCount) {
        topFile = file;
        topFileCount = count;
      }
    }

    let topErrorSig = null;
    let topErrorCount = 0;
    for (const [sig, count] of errorTurnCounts) {
      if (count > topErrorCount) {
        topErrorSig = sig;
        topErrorCount = count;
      }
    }

    // Check consecutive trailing error turns sharing the same error signature.
    let consecutiveSig = null;
    let consecutiveCount = 0;
    const latest = windowTurns[windowTurns.length - 1];
    if (latest && latest.errorSignatures.length > 0) {
      for (const candidateSig of latest.errorSignatures) {
        let streak = 0;
        for (let i = windowTurns.length - 1; i >= 0; i--) {
          if (windowTurns[i].errorSignatures.includes(candidateSig)) streak += 1;
          else break;
        }
        if (streak > consecutiveCount) {
          consecutiveCount = streak;
          consecutiveSig = candidateSig;
        }
      }
    }

    const repeatedErrorSignature = topErrorCount >= 2 ? topErrorSig : null;

    if (topFile && topFileCount >= 3 && topErrorSig && topErrorCount >= 2) {
      return {
        repeatedErrorSignature,
        tunnelVisionSignal: {
          kind: 'repeated-error-loop',
          file: topFile,
          errorSignature: topErrorSig,
          count: Math.max(topFileCount, topErrorCount),
        },
      };
    }

    if (consecutiveSig && consecutiveCount >= 3) {
      return {
        repeatedErrorSignature: consecutiveSig,
        tunnelVisionSignal: {
          kind: 'repeated-error-loop',
          file: topFile ?? null,
          errorSignature: consecutiveSig,
          count: consecutiveCount,
        },
      };
    }

    return {
      repeatedErrorSignature,
      tunnelVisionSignal: null,
    };
  }

  function finishTurn({ assistantText } = {}) {
    if (currentTurn && currentTurn.finished && lastFinishedDiff) {
      return lastFinishedDiff;
    }
    const turn = ensureTurn();
    if (typeof assistantText === 'string' && assistantText.trim()) {
      setAssistantSummary(assistantText);
    }
    turn.finished = true;

    const turnErrorSigs = [...turn.errorSignatures.keys()];
    recentTurns.push({
      turnId: turn.turnId,
      modifiedCodeOrDataFiles: [...turn.modifiedCodeOrDataFiles],
      errorSignatures: turnErrorSigs,
    });
    while (recentTurns.length > MAX_RECENT_TURNS) recentTurns.shift();

    const windowTurns = recentTurns.slice(-TUNNEL_VISION_WINDOW);
    const { repeatedErrorSignature, tunnelVisionSignal } = computeTunnelVision(windowTurns);

    const diff = {
      turnId: turn.turnId,
      substantiveActions: turn.substantiveActions,
      dispatchedPlans: turn.dispatchedPlans.slice(0, MAX_PLANS),
      executedCommands: turn.executedCommands.slice(0, MAX_COMMANDS),
      modifiedCodeOrDataFiles: turn.modifiedCodeOrDataFiles.slice(0, MAX_FILES),
      modifiedDocOrNoteFiles: turn.modifiedDocOrNoteFiles.slice(0, MAX_FILES),
      readOnlyCalls: turn.readOnlyCalls,
      askedUser: turn.askedUser,
      errorCount: turn.errorCount,
      repeatedErrorSignature,
      tunnelVisionSignal,
      lastAssistantSummary: turn.lastAssistantSummary,
      hadUserStopIntent: turn.hadUserStopIntent,
    };
    lastFinishedDiff = diff;
    return diff;
  }

  return {
    startTurn,
    recordToolCall,
    recordToolResult,
    setAssistantSummary,
    finishTurn,
    getCurrentTurn: () => currentTurn,
  };
}
