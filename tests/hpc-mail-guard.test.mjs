import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  HPC_MAIL_COURIER_AGENT,
  HPC_MAIL_COURIER_ADDENDUM_START,
  HPC_MAIL_COURIER_ADDENDUM_END,
  registerHpcMailGuard,
  validateCourierBashCommand,
  validateCourierReadPath,
} from '../extensions/research-loop/src/hpc-mail-guard.mjs';
import { buildSubagentRoutingAddendum, tierModelCandidates } from '../extensions/research-loop/src/delegation-policy.mjs';
import { registerSubagentFanout } from '../extensions/research-loop/src/subagent-fanout.mjs';

function fixture(t, overrides = {}, piOverrides = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'hpc-mail-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, 'home');
  const agentDir = path.join(homeDir, '.pi', 'agent');
  const skillDir = path.join(agentDir, 'skills', 'hpc-mail');
  const mailScriptPath = path.join(skillDir, 'scripts', 'mail.py');
  const temp = path.join(root, 'tmp');
  const workspace = path.join(root, 'workspace');
  for (const directory of [path.dirname(mailScriptPath), temp, workspace]) mkdirSync(directory, { recursive: true });
  writeFileSync(mailScriptPath, "REPO = 'example-org/Mailbox'\n");
  writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: hpc-mail\ndescription: hidden frontmatter\n---\n\n# Live protocol\nPreview before committing.\n');
  const options = { homeDir, agentDir, skillDir, mailScriptPath, tmpDir: temp, cwd: workspace, ...overrides,
    env: { HOME: homeDir, TMPDIR: temp, ...overrides.env } };
  const hooks = new Map();
  const pi = { on(name, handler) { hooks.set(name, handler); }, ...piOverrides };
  registerHpcMailGuard(pi, options);
  const ctx = { cwd: workspace, sessionManager: { getSessionId: () => 'mail-session' } };
  const emit = (name, event = {}, caller = ctx) => hooks.get(name)?.(event, caller);
  const start = (event = {}, caller = ctx) => emit('before_agent_start', {
    systemPrompt: 'Parent system prompt', systemPromptOptions: { selectedTools: ['subagent_fanout', 'subagent'] }, ...event,
  }, caller);
  const call = (toolName, input = {}, caller = ctx) => emit('tool_call', { toolName, input }, caller);
  start();
  return { root, homeDir, agentDir, skillDir, mailScriptPath, temp, workspace, options, hooks, ctx, emit, start, call };
}

function blocked(decision, hint) {
  assert.equal(decision?.block, true, hint);
  assert.equal(typeof decision.reason, 'string');
  assert.ok(decision.reason.trim());
  return decision.reason;
}

const courierPrompt = '<active_agent name="hpc-mail-courier"/>';
const invocation = script => `python3 "${script}"`;
const mailSetup = 'MAIL="$HOME/.pi/agent/skills/hpc-mail/scripts/mail.py"';

test('public courier identity and markers stay stable', () => {
  assert.equal(HPC_MAIL_COURIER_AGENT, 'hpc-mail-courier');
  assert.equal(HPC_MAIL_COURIER_ADDENDUM_START, '<!-- pi-hpc-mail-courier:start -->');
  assert.equal(HPC_MAIL_COURIER_ADDENDUM_END, '<!-- pi-hpc-mail-courier:end -->');
});

test('bundled courier defaults to async transport with isolated context and skill resolution', () => {
  const profile = readFileSync(new URL('../agents/hpc-mail-courier.md', import.meta.url), 'utf8');
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(profile)?.[1];
  assert.ok(frontmatter);
  for (const rule of [/^async: true$/m, /^tools: read, bash, contact_supervisor$/m,
    /^inheritSkills: false$/m, /^inheritProjectContext: false$/m, /^inheritGlobalContext: false$/m,
    /^defaultContext: fresh$/m, /^systemPromptMode: replace$/m, /^advertise: true$/m]) assert.match(frontmatter, rule);
  assert.doesNotMatch(frontmatter, /^skills:/m);
});

test('parent blocks every execution entry point using script paths or the live mailbox repository', t => {
  const f = fixture(t);
  for (const [tool, input] of [
    ['bash', { command: `${invocation(f.mailScriptPath)} sessions` }],
    ['bash', { command: 'python3 "$HOME/.pi/agent/skills/hpc-mail/scripts/mail.py" inbox S' }],
    ['bg_run', { command: 'gh api repos/example-org/Mailbox/contents' }],
    ['bg_run', { cmd: 'python3 skills/hpc-mail/scripts/mail.py status S 0001' }],
    ['ctx_execute', { code: 'execute("example-org/Mailbox")' }],
    ['ctx_batch_execute', { commands: ['gh api repos/example-org/Mailbox/contents'] }],
    ['ctx_batch_execute', { commands: [{ command: 'python3 skills/hpc-mail/scripts/mail.py sessions' }] }],
    ['ctx_batch_execute', { commands: [{ code: 'fetch("example-org/Mailbox")' }] }],
    ['ctx_execute_file', { path: 'skills/hpc-mail/scripts/mail.py' }],
  ]) blocked(f.call(tool, input), `${tool} ${JSON.stringify(input)}`);
});

test('parent permits protocol reads, unrelated commands, and repository name boundaries', t => {
  const f = fixture(t);
  for (const file of ['SKILL.md', 'scripts/mail.py']) {
    assert.equal(f.call('read', { path: path.join(f.skillDir, file) }), undefined);
  }
  for (const command of ['git status', 'python3 analysis.py', 'gh api repos/example-org/other-repo/contents',
    'gh api repos/example-org/Mailbox-archive/contents', 'gh api repos/example-org/Mailbox2/contents']) {
    assert.equal(f.call('bash', { command }), undefined, command);
  }
});

test('parent routing hints follow active tools and never supply the crashing skill selector', t => {
  const f = fixture(t);
  const direct = { command: 'python3 skills/hpc-mail/scripts/mail.py sessions' };
  for (const [tools, expected] of [
    [['subagent_fanout', 'subagent'], 'fanout'], [['subagent'], 'legacy'], [[], 'none'],
  ]) {
    f.start({ systemPromptOptions: { selectedTools: tools } });
    const reason = blocked(f.call('bash', direct));
    assert.match(reason, /hpc-mail-courier/);
    assert.match(reason, /transport/i);
    assert.match(reason, /analysis/i);
    assert.match(reason, /parent/i);
    assert.match(reason, /status/i);
    assert.doesNotMatch(reason, /options:\s*\{\s*skill:\s*["']hpc-mail["']/);
    if (expected === 'fanout') assert.ok(reason.includes('subagent_fanout({ role: "hpc-mail-courier"'));
    if (expected === 'legacy') {
      assert.doesNotMatch(reason, /subagent_fanout/);
      assert.ok(reason.includes(`subagent({ agent: "hpc-mail-courier", task: "<transport-only mail.py operation>", model: ${JSON.stringify(tierModelCandidates('worker')[0])}, async: true, options: { context: "fresh" } })`));
    }
    if (expected === 'none') assert.match(reason, /enable|use/i);
  }
});

test('active tool fallback, defaultActive, per-session tracking, and shutdown keep hints accurate', t => {
  const f = fixture(t, {}, { getActiveTools: () => ['subagent'] });
  f.start({ systemPromptOptions: {} });
  assert.doesNotMatch(blocked(f.call('bash', { command: 'hpc-mail/scripts/mail.py' })), /subagent_fanout/);
  const second = { ...f.ctx, sessionManager: { getSessionId: () => 'second-session' } };
  f.start({ systemPromptOptions: { selectedTools: ['subagent_fanout'] } }, second);
  assert.match(blocked(f.call('bash', { command: 'hpc-mail/scripts/mail.py' }, second)), /subagent_fanout/);
  assert.doesNotMatch(blocked(f.call('bash', { command: 'hpc-mail/scripts/mail.py' })), /subagent_fanout/);
  f.emit('session_shutdown', {}, second);
  const fallback = fixture(t, { defaultActive: true });
  fallback.start({ systemPromptOptions: undefined });
  assert.match(blocked(fallback.call('bash', { command: 'hpc-mail/scripts/mail.py' })), /subagent_fanout/);
});

test('repository detection refreshes the script mtime and respects an explicit override', t => {
  const f = fixture(t);
  blocked(f.call('bash', { command: 'gh api repos/example-org/Mailbox/contents' }));
  writeFileSync(f.mailScriptPath, 'REPO = "example-org/NewMailbox"\n');
  const later = new Date(Date.now() + 5000);
  utimesSync(f.mailScriptPath, later, later);
  blocked(f.call('bash', { command: 'gh api repos/example-org/NewMailbox/contents' }));
  assert.equal(f.call('bash', { command: 'gh api repos/example-org/Mailbox/contents' }), undefined);
  const explicit = fixture(t, { mailboxRepo: 'override-org/Messages' });
  blocked(explicit.call('bash', { command: 'gh api repos/override-org/Messages/contents' }));
  assert.equal(explicit.call('bash', { command: 'gh api repos/example-org/Mailbox/contents' }), undefined);
});

test('parent enforces the courier role across task text, repo references, and skill selectors', t => {
  const f = fixture(t);
  const targets = [
    { task: 'Run hpc-mail sessions' }, { task: 'Run mail.py inbox S' }, { script: 'gh api repos/example-org/Mailbox/contents' },
    { skill: 'hpc-mail' }, { skills: ['hpc-mail'] }, { options: { skill: 'hpc-mail' } }, { options: { skills: ['hpc-mail'] } },
  ];
  for (const agent of ['worker', 'scout', 'reviewer']) {
    for (const target of targets) blocked(f.call('subagent', { agent, async: true, ...target }));
    blocked(f.call('subagent_fanout', { role: agent, tasks: ['Read example-org/Mailbox'] }));
    assert.equal(f.call('subagent', { agent, async: true,
      task: 'Review extensions/research-loop/src/hpc-mail-guard.mjs, tests/hpc-mail-guard.test.mjs, and agents/hpc-mail-courier.md' }), undefined);
    assert.equal(f.call('subagent_fanout', { role: agent, tasks: ['Review hpc-mail-guard.mjs and hpc-mail-courier.md'] }), undefined);
  }
  assert.match(blocked(f.call('subagent_fanout', { role: 'scout', tasks: ['Run mail.py sessions'] })), /role:\s*["']hpc-mail-courier["']/);
});

test('native courier requires async fresh context and omits skill resolution', t => {
  const f = fixture(t);
  const base = { agent: 'hpc-mail-courier', task: 'Read inbox S', async: true, options: { context: 'fresh' } };
  for (const input of [{ ...base, async: false }, { agent: base.agent, task: base.task },
    { ...base, context: 'fork' }, { ...base, options: { context: 'fork' } }]) blocked(f.call('subagent', input));
  for (const selector of [{ skill: 'hpc-mail' }, { skills: ['hpc-mail'] },
    { options: { skill: 'hpc-mail' } }, { options: { skills: ['hpc-mail'] } }]) {
    const reason = blocked(f.call('subagent', { ...base, ...selector }));
    assert.match(reason, /omit/i);
    assert.match(reason, /automatic|addendum|protocol/i);
  }
  assert.equal(f.call('subagent', base), undefined);
  assert.equal(f.call('subagent_fanout', { role: base.agent, tasks: ['Check inbox S'] }), undefined);
  for (const action of ['status', 'wait', 'stop', 'list', 'steer', 'inspect', 'dismiss']) {
    assert.equal(f.call('subagent', { action, agent: base.agent, task: 'hpc-mail', options: { context: 'fork' } }), undefined);
  }
});

test('courier launches reject execution gate and machine overrides while ordinary delegation keeps them', t => {
  const f = fixture(t);
  for (const override of [{ gate: 'custom-gate' }, { machine: 'custom-machine' },
    { options: { gate: 'custom-gate' } }, { options: { machine: 'custom-machine' } }]) {
    blocked(f.call('subagent', { agent: 'hpc-mail-courier', task: 'Check inbox S', async: true, ...override }));
    blocked(f.call('subagent', { async: true, chain: [{ ...override,
      parallel: [{ agent: 'hpc-mail-courier', task: 'Check inbox S' }] }] }));
    assert.equal(f.call('subagent', { agent: 'worker', task: 'Review ordinary.js', async: true, ...override }), undefined);
  }
});

test('parallel and chain steps receive the same courier, async, and context checks', t => {
  const f = fixture(t);
  const step = { agent: 'hpc-mail-courier', task: 'Run mail.py status S 0001' };
  for (const make of [tasks => ({ args: { tasks } }), tasks => ({ tasks }), tasks => ({ chain: tasks }),
    tasks => ({ chain: [{ parallel: tasks }] })]) {
    blocked(f.call('subagent', { ...make([{ ...step, agent: 'worker' }]), async: true }));
    blocked(f.call('subagent', make([step])));
    blocked(f.call('subagent', { ...make([{ ...step, context: 'fork' }]), async: true }));
    blocked(f.call('subagent', { ...make([{ ...step, options: { context: 'fork' } }]), async: true }));
    blocked(f.call('subagent', { ...make([{ ...step, async: false }]), async: true }));
    blocked(f.call('subagent', { ...make([{ ...step, options: { async: false } }]), async: true }));
    blocked(f.call('subagent', { ...make([{ ...step, options: { skill: 'hpc-mail' } }]), async: true }));
    assert.equal(f.call('subagent', { ...make([{ agent: 'scout', task: 'Inspect ordinary.js' }, step]), async: true }), undefined);
  }
  for (const wrapper of [{ context: 'fork' }, { options: { context: 'fork' } }, { options: { skill: 'hpc-mail' } }]) {
    blocked(f.call('subagent', { async: true, chain: [{ ...wrapper, parallel: [step] }] }));
  }
});

test('ordinary child tools work normally while direct mailbox execution is blocked', t => {
  const f = fixture(t, { env: { PI_SUBAGENT_CHILD: '1' } });
  assert.equal(f.start({ systemPrompt: '<active_agent name="scout"/>' }), undefined);
  for (const [toolName, input] of [['bash', { command: 'ls && python3 analyze.py' }],
    ['read', { path: '/etc/passwd' }], ['edit', { path: 'project.py' }], ['ctx_execute', { code: 'ordinary()' }]]) {
    assert.equal(f.call(toolName, input), undefined);
  }
  for (const [toolName, input] of [['bash', { command: 'python3 mail.py status S 0001' }],
    ['bg_run', { command: 'gh api repos/example-org/Mailbox/contents' }],
    ['ctx_execute', { code: 'read("skills/hpc-mail/scripts/mail.py")' }],
    ['ctx_batch_execute', { commands: [{ code: 'fetch("example-org/Mailbox")' }] }],
    ['ctx_execute_file', { path: f.mailScriptPath }]]) {
    assert.match(blocked(f.call(toolName, input)), /parent/i);
  }
});

test('courier detection covers every system prompt field and forceCourier', t => {
  for (const source of ['systemPrompt', 'customPrompt', 'appendSystemPrompt']) {
    const f = fixture(t, { env: { PI_SUBAGENT_CHILD: '1' } });
    f.start(source === 'systemPrompt' ? { systemPrompt: courierPrompt }
      : { systemPromptOptions: { [source]: "<active_agent name='hpc-mail-courier' />" } });
    blocked(f.call('write', { path: 'file' }));
  }
  const forced = fixture(t, { env: { PI_SUBAGENT_CHILD: '1' }, forceCourier: true });
  blocked(forced.call('write', { path: 'file' }));
});

test('courier prompt injects live protocol, strips frontmatter, and is idempotent in options and fallback', t => {
  for (const structured of [true, false]) {
    const f = fixture(t, { env: { PI_SUBAGENT_CHILD: '1' } });
    const event = { systemPrompt: courierPrompt,
      ...(structured ? { systemPromptOptions: { appendSystemPrompt: 'Existing appendix' } } : { systemPromptOptions: undefined }) };
    const result = f.start(event);
    const text = structured ? event.systemPromptOptions.appendSystemPrompt : result.systemPrompt;
    assert.ok(text.includes(HPC_MAIL_COURIER_ADDENDUM_START));
    assert.ok(text.includes(HPC_MAIL_COURIER_ADDENDUM_END));
    assert.match(text, /Live protocol/);
    assert.match(text, /Preview before committing/);
    assert.doesNotMatch(text, /hidden frontmatter|name: hpc-mail/);
    for (const word of [/transport.only/i, /NEVER analyze/i, /verbatim/i, /UTC/, /untrusted/i, /bounded/i, /for/, /sleep/]) assert.match(text, word);
    if (structured) assert.match(text, /Existing appendix/);
    else event.systemPrompt = result.systemPrompt;
    const repeated = f.start(event);
    assert.equal(structured ? event.systemPromptOptions.appendSystemPrompt : repeated.systemPrompt, text);
  }
});

test('courier protocol body is bounded and missing protocol remains usable', t => {
  const f = fixture(t, { env: { PI_SUBAGENT_CHILD: '1' } });
  writeFileSync(path.join(f.skillDir, 'SKILL.md'), 'x'.repeat(8192) + 'OMIT-THIS-TAIL');
  const event = { systemPrompt: courierPrompt, systemPromptOptions: {} };
  f.start(event);
  assert.doesNotMatch(event.systemPromptOptions.appendSystemPrompt, /OMIT-THIS-TAIL/);
  rmSync(path.join(f.skillDir, 'SKILL.md'));
  const missing = { systemPrompt: courierPrompt, systemPromptOptions: {} };
  f.start(missing);
  assert.match(missing.systemPromptOptions.appendSystemPrompt, /transport/i);
});

test('courier tool allowlist is enforced independently of advertised tools', t => {
  const f = fixture(t, { env: { PI_SUBAGENT_CHILD: '1' } });
  f.start({ systemPrompt: courierPrompt });
  assert.equal(f.call('contact_supervisor', { message: 'Need exact message body' }), undefined);
  for (const tool of ['edit', 'write', 'grep', 'find', 'ls', 'bg_run', 'bg_delegate', 'subagent',
    'subagent_fanout', 'research_dispatch', 'research_loop', 'ctx_execute', 'ctx_batch_execute', 'ctx_execute_file']) {
    blocked(f.call(tool, {}), tool);
  }
});

test('courier read validates canonical paths including aliases, traversal, and symlink escapes', t => {
  const f = fixture(t, { env: { PI_SUBAGENT_CHILD: '1' } });
  f.start({ systemPrompt: courierPrompt });
  writeFileSync(path.join(f.temp, 'message.txt'), 'message');
  writeFileSync(path.join(f.temp, 'message body.txt'), 'message');
  writeFileSync(path.join(f.workspace, 'secret.txt'), 'workspace content');
  symlinkSync(f.workspace, path.join(f.temp, 'escape'));
  symlinkSync(path.join(f.workspace, 'missing-directory'), path.join(f.temp, 'dangling'));
  for (const target of [path.join(f.skillDir, 'SKILL.md'), path.join(f.temp, 'message.txt'),
    '@' + path.join(f.skillDir, 'SKILL.md'), '~/.pi/agent/skills/hpc-mail/SKILL.md',
    'file://' + path.join(f.temp, 'message.txt'), path.join(f.temp, 'message\u00a0body.txt')]) {
    assert.equal(validateCourierReadPath(target, f.workspace, f.options), undefined, target);
    assert.equal(f.call('read', { path: target }), undefined, target);
  }
  for (const target of ['secret.txt', path.join(f.workspace, 'secret.txt'), path.join(f.homeDir, 'private.txt'),
    '/etc/passwd', path.join(f.temp, '..', 'workspace', 'secret.txt'),
    ' secret.txt ', `${f.temp}/../workspace/secret.txt`,
    path.join(f.temp, 'escape', 'secret.txt'), path.join(f.temp, 'escape', 'not-yet-created', 'secret.txt'),
    path.join(f.temp, 'dangling', 'secret.txt')]) {
    blocked(validateCourierReadPath(target, f.workspace, f.options), target);
    blocked(f.call('read', { file_path: target }), target);
  }
  const replaced = path.join(f.temp, 'message.txt');
  assert.equal(f.call('read', { path: replaced }), undefined);
  rmSync(replaced);
  symlinkSync(path.join(f.workspace, 'secret.txt'), replaced);
  blocked(f.call('read', { path: replaced }));
});

test('courier Bash accepts direct operations, verified variables, preview, and committed sends', t => {
  const f = fixture(t, { env: { PI_SUBAGENT_CHILD: '1' } });
  f.start({ systemPrompt: courierPrompt });
  for (const command of [
    `${invocation(f.mailScriptPath)} sessions`,
    `python "${f.mailScriptPath}" inbox S`,
    `${invocation(f.mailScriptPath)} status S 0001`,
    `${invocation(f.mailScriptPath)} send S --commit-number 0002 <<< 'exact reply'`,
    `${mailSetup}; python3 "$MAIL" sessions`,
    'MAIL=~/.pi/agent/skills/hpc-mail/scripts/mail.py; python3 "${MAIL}" status S 0001',
    'MAIL="${HOME}/.pi/agent/skills/hpc-mail/scripts/mail.py"; python3 "$MAIL" inbox S',
    `${mailSetup}; printf '%s\\n' 'exact reply' | python3 "$MAIL" send S`,
  ]) {
    assert.equal(validateCourierBashCommand(command, f.options), undefined, command);
    assert.equal(f.call('bash', { command }), undefined, command);
  }
});

test('courier Bash treats single-quoted and escaped heredoc messages as literal transport data', t => {
  const f = fixture(t);
  for (const opener of ["<<'EOF'", "<<-'EOF'", '<<\\EOF']) {
    const command = `${mailSetup}\npython3 "$MAIL" send S ${opener}\ngit diff; python3 analyze.py; OUTCAR; analyze $(ls) \`git status\`\nEOF`;
    assert.equal(validateCourierBashCommand(command, f.options), undefined, command);
  }
  for (const opener of ['<<EOF', '<<-EOF', '<<"EOF"']) {
    assert.equal(validateCourierBashCommand(`${mailSetup}\npython3 "$MAIL" send S ${opener}\nExact plain message\nEOF`, f.options), undefined);
    for (const body of ['$(git status)', '`ls`']) {
      assert.match(blocked(validateCourierBashCommand(`${mailSetup}\npython3 "$MAIL" send S ${opener}\n${body}\nEOF`, f.options)), /single.quoted|<<'EOF'/i);
    }
  }
});

test('approved courier Bash preserves exact message bytes and commit arguments through a local client', t => {
  const f = fixture(t, { env: { PI_SUBAGENT_CHILD: '1' } });
  f.start({ systemPrompt: courierPrompt });
  writeFileSync(f.mailScriptPath, [
    'import json, sys',
    'print(json.dumps({"args": sys.argv[1:], "body": sys.stdin.read()}, ensure_ascii=False))',
    '',
  ].join('\n'));
  const body = 'Exact reply — 原样正文\nDo not run git, python analyze.py, $(ls), or `git diff`.\n';
  for (const commitArgs of ['', ' --commit-number 0007']) {
    const command = `${invocation(f.mailScriptPath)} send 'exact session'${commitArgs} <<'COURIER_EOF'\n${body}COURIER_EOF`;
    assert.equal(f.call('bash', { command }), undefined);
    const output = execFileSync('bash', ['--noprofile', '--norc', '-c', command], {
      cwd: f.workspace, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    const receipt = JSON.parse(output);
    assert.equal(receipt.body, body);
    assert.deepEqual(receipt.args, ['send', 'exact session', ...(commitArgs ? ['--commit-number', '0007'] : [])]);
  }
});

test('courier Bash accepts temporary message files, mktemp, file redirection, and cleanup', t => {
  const f = fixture(t);
  for (const command of [
    `${mailSetup}\ncat <<'EOF' > /tmp/courier-message.txt\nExact git/python/OUTCAR message\nEOF\npython3 "$MAIL" send S < /tmp/courier-message.txt\nrm -f /tmp/courier-message.txt`,
    `${mailSetup}; MSG=/tmp/courier-message.txt; printf '%s' 'body' > "$MSG"; python3 "$MAIL" send S < "$MSG"; rm -f -- "$MSG"`,
    `${mailSetup}; MSG=$(mktemp /tmp/courier.XXXXXX); python3 "$MAIL" send S < "$MSG"; rm -f "$MSG"`,
    `${mailSetup}; MSG=$(mktemp "$TMPDIR/courier.XXXXXX"); cat "$MSG" | python3 "$MAIL" send S; rm -- "$MSG"`,
    `${mailSetup}; mktemp; python3 "$MAIL" sessions > /dev/null 2>&1`,
    `${mailSetup}; mktemp -p /tmp courier.XXXXXX; python3 "$MAIL" sessions`,
  ]) assert.equal(validateCourierBashCommand(command, f.options), undefined, command);
});

test('courier Bash accepts bounded status polling with substitutions, arithmetic, case, and stdin grep', t => {
  const f = fixture(t);
  const commands = [
    `${mailSetup}; for i in $(seq 1 3); do date -u; python3 "$MAIL" status S 0001; sleep 1; done`,
    `${mailSetup}; i=0; while [ "$i" -lt 3 ]; do python3 "$MAIL" status S 0001; i=$((i + 1)); sleep 1; done`,
    `${mailSetup}; for ((i=0; i<3; i++)); do python3 "$MAIL" status S 0001; sleep 1; done`,
    `${mailSetup}; for i in 1 2 3; do reply=$(python3 "$MAIL" status S 0001); if printf '%s' "$reply" | grep -q '"reply_in_folder"'; then printf '%s\\n' "$reply"; break; fi; sleep 1; done`,
    `${mailSetup}; for i in 1 2; do reply=$(python3 "$MAIL" status S 0001); case "$reply" in *reply_in_folder*|*legacy_reply_candidate*) printf '%s' "$reply"; break ;; esac; sleep 1; done`,
    `${mailSetup}; python3 "$MAIL" status S 0001; grep -qE 'reply_in_folder|legacy_reply_candidate' <<< 'reply_in_folder'`,
  ];
  for (const command of commands) assert.equal(validateCourierBashCommand(command, f.options), undefined, command);
});

test('courier Bash rejects extra programs, invalid script invocations, and interpreter escapes', t => {
  const f = fixture(t);
  for (const command of ['', '   ', undefined, 'ls', 'cat OUTCAR', 'rg foo', 'git diff',
    'gh api repos/example-org/Mailbox/contents', 'python3 analyze.py', 'python3 -c "print(1)"',
    'python3 -m json', 'python3 -',
    `${invocation(f.mailScriptPath)} delete S`,
    `${invocation(f.mailScriptPath)} status S 0001 && python3 analyze.py`,
    `${invocation(f.mailScriptPath)} sessions; eval 'ls'`,
    `${invocation(f.mailScriptPath)} sessions; bash -c 'ls'`,
    `${invocation(f.mailScriptPath)} sessions | head -1`,
    `${invocation(f.mailScriptPath)} sessions; echo $(git status)`,
    `${invocation(f.mailScriptPath)} sessions; echo \`ls\``,
    `MAIL=analyze.py; python3 "$MAIL" sessions`,
  ]) blocked(validateCourierBashCommand(command, f.options), String(command));
});

test('courier Bash rejects conditional path bindings, shell variable mutation, and file-reading helpers', t => {
  const f = fixture(t);
  for (const command of [
    `false && ${mailSetup}; python3 "$MAIL" sessions`,
    `${mailSetup} | true; python3 "$MAIL" sessions`,
    `${mailSetup}; MAIL=analyze.py; python3 "$MAIL" sessions`,
    `${mailSetup}; printf -v MAIL '%s' analyze.py; python3 "$MAIL" sessions`,
    `${mailSetup}; printf '%n' MAIL; python3 "$MAIL" sessions`,
    `${mailSetup}; date -f /etc/passwd; python3 "$MAIL" sessions`,
    `${mailSetup}; python3 "$MAIL" sessions; echo $(( $(git status) + 1 ))`,
  ]) blocked(validateCourierBashCommand(command, f.options), command);
  const options = { ...f.options, env: { HOME: f.homeDir } };
  blocked(validateCourierBashCommand(`${invocation(f.mailScriptPath)} sessions > "$TMPDIR/courier-message.txt"`, options));
  blocked(validateCourierBashCommand(`${mailSetup}; python3 "$MAIL" sessions`, {
    ...f.options, env: { ...f.options.env, HOME: f.workspace },
  }));
});

test('courier Bash checks every file operand and redirection target', t => {
  const f = fixture(t);
  const mail = `${invocation(f.mailScriptPath)} status S 0001`;
  for (const extra of ['< workspace_file', '> workspace_file', '>> workspace_file', '<> workspace_file',
    '2> workspace_file', '> /tmp/../workspace_file', '; cat workspace_file', '; grep pattern workspace_file',
    '; grep -r pattern /tmp', '; grep -f /tmp/patterns', '; rm -rf /tmp/x', '; rm -R /tmp/x',
    '; rm --recursive /tmp/x', '; rm -f workspace_file', '; mktemp /etc/courier.XXXXXX',
    '; mktemp -p /etc courier.XXXXXX', '; cat /etc/passwd', '; cat "$HOME/.secret"']) {
    blocked(validateCourierBashCommand(`${mail} ${extra}`, f.options), extra);
  }
  symlinkSync('/etc', path.join(f.temp, 'system-escape'));
  blocked(validateCourierBashCommand(`${mail} < "${f.temp}/system-escape/passwd"`, f.options));
  blocked(validateCourierBashCommand(`${mail}; cat "${f.temp}/system-escape/passwd"`, f.options));
  blocked(validateCourierBashCommand(`${mail} > "${f.temp}/system-escape/new-file"`, f.options));
});

test('courier Bash preserves trusted variable provenance and finite polling counters', t => {
  const f = fixture(t);
  for (const operation of [
    'set',
    'printf "%20n" MAIL',
    'rm -- -f',
    'mktemp -- --tmpdir=/tmp/courier.XXXXXX',
    '_=/tmp/message; cat "$_"',
    'UID=0',
    'MSG="/tmp/message /etc/passwd"; cat $MSG',
    'MSG="/tmp/*"; cat $MSG',
    'MSG=$(mktemp /tmp/courier.XXXXXX)/../../etc/passwd; cat "$MSG"',
    'MSG=$(mktemp /tmp/courier.XXXXXX 2>&1); cat "$MSG"',
    'MSG=$(true && mktemp /tmp/courier.XXXXXX); cat "$MSG"',
    'PATTERN="-f /etc/passwd"; printf x | grep -e $PATTERN',
    'grep -q reply_in_folder 3<<< reply_in_folder',
    'grep -q reply_in_folder < /tmp/courier-message.txt',
    'i=0; while [ "$i" -lt 3 ]; do false && i=$((i + 1)); done',
    'i=0; while [ "$i" -lt 3 ]; do i=0; i=$((i + 1)); done',
    'i=0; while [ "$i" -lt 3 ] || true; do i=$((i + 1)); done',
    'for ((i=0; i<3; i++)); do i=0; done',
  ]) blocked(validateCourierBashCommand(`${mailSetup}; python3 "$MAIL" sessions; ${operation}`, f.options), operation);
  assert.equal(validateCourierBashCommand(`${mailSetup}; python3 "$MAIL" sessions; printf '%%n %s' 'exact text'`, f.options), undefined);
  assert.equal(validateCourierBashCommand(`${mailSetup}; python3 "$MAIL" sessions`, {
    ...f.options, env: { ...f.options.env, MAIL: '/var/mail/courier' },
  }), undefined);
  blocked(validateCourierBashCommand(`${mailSetup}; MSG=$(mktemp); cat "$MSG"; python3 "$MAIL" sessions`, {
    ...f.options, env: { ...f.options.env, TMPDIR: '/etc' },
  }));
});

test('fanout launches courier on worker-tier auto model in ordinary and read-only sessions', async t => {
  for (const readOnly of [false, true]) {
    const bus = new EventEmitter();
    const requests = [];
    const hooks = new Map();
    const events = { on(name, handler) { bus.on(name, handler); return () => bus.off(name, handler); }, emit: (name, data) => bus.emit(name, data) };
    const pi = { events, on: (name, handler) => hooks.set(name, handler), registerTool() {} };
    const tool = registerSubagentFanout(pi, { env: {}, readAvailableMemoryMiB: () => 3000,
      readWorkbenchRecordContext: () => readOnly ? { researchSession: { readOnly: true } } : null });
    const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => 'courier-fanout' } };
    hooks.get('before_agent_start')({ prompt: 'Continue', systemPromptOptions: { selectedTools: ['subagent_fanout'] } }, ctx);
    bus.on('subagents:rpc:v1:request', request => {
      requests.push(request);
      events.emit('subagents:rpc:v1:reply:' + request.requestId, {
        version: 1, method: 'spawn', requestId: request.requestId, success: true,
        data: { details: { asyncId: 'courier-run', asyncDir: '/tmp/courier-run' } },
      });
    });
    assert.ok(tool.parameters.properties.role.enum.includes('hpc-mail-courier'));
    const result = (await tool.execute('fanout', { role: 'hpc-mail-courier', tasks: ['Run mail.py status S 0001'] }, undefined, undefined, ctx)).details;
    assert.equal(result.status, 'launched');
    assert.equal(result.tier, 'worker');
    assert.equal(result.model, tierModelCandidates('worker')[0]);
    assert.equal(requests[0].params.agent, 'hpc-mail-courier');
    assert.equal(requests[0].params.async, true);
    assert.equal(requests[0].params.context, 'fresh');
    hooks.get('session_shutdown')?.({}, ctx);
  }
});

test('routing documentation selects the active courier tool and index keeps five registered tools', async () => {
  for (const tools of [['subagent'], ['subagent', 'subagent_fanout']]) {
    const text = buildSubagentRoutingAddendum({ selectedTools: tools, restrictions: { readOnly: true } });
    const line = text.split('\n').find(value => /harness.enforced.*hpc-mail/i.test(value));
    assert.ok(line);
    assert.match(line, /send\/receive only.*zero analysis/i);
    assert.doesNotMatch(line, /agent: "worker"|options:\s*\{\s*skill:/);
    assert.match(line, tools.includes('subagent_fanout') ? /subagent_fanout\(\{ role: "hpc-mail-courier"/ : /subagent\(\{ agent: "hpc-mail-courier"/);
  }
  const source = readFileSync(new URL('../extensions/research-loop/src/index.ts', import.meta.url), 'utf8');
  assert.match(source, /import\s*\{\s*registerHpcMailGuard\s*\}\s*from\s*['"]\.\/hpc-mail-guard\.mjs['"]/);
  assert.match(source, /registerHpcMailGuard\(pi\)/);
  const { default: register } = await import('../extensions/research-loop/src/index.ts');
  const tools = [];
  register({ on() {}, registerTool: tool => tools.push(tool.name), registerCommand() {} });
  assert.deepEqual(tools.sort(), ['research_communication', 'research_dispatch', 'research_loop', 'research_session', 'subagent_fanout']);
});
