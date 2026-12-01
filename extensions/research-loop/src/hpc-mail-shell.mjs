import path from 'node:path';
import { isTemporaryTarget } from './hpc-mail-paths.mjs';
import { tokenizeShell } from './hpc-mail-shell-lexer.mjs';

const separators = new Set([';', '\n', '&&', '||', '|']);
const mailOperations = new Set(['sessions', 'inbox', 'status', 'send']);
const reservedVariable = /^(?:_|HOME|PATH|TMPDIR|IFS|ENV|BASH.*|CDPATH|SHELLOPTS|GLOBIGNORE|PYTHON.*|LD_.*|DYLD_.*|PROMPT_COMMAND|PS\d|RANDOM|SRANDOM|SECONDS|EPOCH.*|LINENO|FUNCNAME|DIRSTACK|PIPESTATUS|OPTIND|OPTARG|UID|EUID|PPID|GROUPS|SHLVL|GH_.*|GITHUB_.*|.*_PROXY|SSL_CERT_.*)$/;
const number = /^-?\d+(?:\.\d+)?$/;
const fail = message => { throw new Error(message); };
const literal = value => ({ type: 'word', raw: value, value, parts: [{ type: 'literal', value }] });
const keyword = (token, value) => token?.type === 'word' && token.raw === value;

// This deliberately accepts a small shell grammar. Unknown syntax fails closed.
class CourierShell {
  constructor(source, options, variables = new Map(), nesting = 0) {
    if (nesting > 12 || source.length > 131072) fail('Courier shell command is too large or deeply nested.');
    this.tokens = tokenizeShell(source);
    this.options = options;
    this.variables = new Map(variables);
    this.index = 0;
    this.depth = 0;
    this.nesting = nesting;
    this.mailCount = 0;
    this.commands = [];
    this.expansions = new WeakMap();
    this.loops = [];
  }

  wordValue(word) {
    if (!word || word.type !== 'word') return;
    let result = '';
    for (const part of word.parts) {
      if (part.type === 'literal') result += part.value;
      else if (part.type === 'variable') {
        const value = part.value === 'HOME' ? this.options.env?.HOME
          : part.value === 'TMPDIR' ? this.options.env?.TMPDIR : this.variables.get(part.value)?.value;
        if (value === undefined) return;
        result += value;
      } else return;
    }
    if (word.raw.startsWith('~/')) result = path.join(this.options.env?.HOME ?? this.options.homeDir, result.slice(2));
    return result;
  }

  expansion(word) {
    if (this.expansions.has(word)) return this.expansions.get(word);
    const results = [];
    for (const part of word.parts) {
      if (part.type === 'variable' && !['HOME', 'TMPDIR', '?', '$'].includes(part.value)
        && !this.variables.has(part.value)) fail('Courier commands may expand locally assigned variables only.');
      if (part.type === 'substitution') {
        const child = new CourierShell(part.value, this.options, this.variables, this.nesting + 1);
        child.list();
        if (child.index !== child.tokens.length) fail('Unsupported command substitution syntax.');
        this.mailCount += child.mailCount;
        results.push(child);
      }
      if (part.type === 'arithmetic') this.arithmetic(part.value);
    }
    this.expansions.set(word, results);
    return results;
  }

  isTemporary(word) {
    if (word.glob) return false;
    const value = this.wordValue(word);
    if (value !== undefined) {
      if (value.split(/[\\/]/).includes('..') || word.unquotedExpansion && /[\s*?[{]/.test(value)) return false;
      return path.isAbsolute(value) && isTemporaryTarget(value, this.options, [this.options.tmpDir, '/tmp']);
    }
    // mktemp variables denote newly created paths and must remain a single quoted operand.
    const parts = word.parts.filter(part => part.type !== 'literal' || part.value);
    return !word.unquotedExpansion && parts.length === 1 && parts[0].type === 'variable'
      && this.variables.get(parts[0].value)?.kind === 'temporary';
  }

  isMail(word) {
    const target = this.wordValue(word);
    if (!target || word.glob || /[\s*?[{]/.test(target) && word.unquotedExpansion) return false;
    if (target.split(/[\\/]/).includes('..')) return false;
    // A temporary or workspace script with a similar basename is never trusted.
    return path.resolve(this.options.cwd ?? process.cwd(), target) === path.resolve(this.options.mailScriptPath);
  }

  arithmetic(expression, { initialize = false, conditional = this.conditional === true } = {}) {
    if (!/^[\w\s+*/%<>=!&|^~?:().-]+$/.test(expression)
      || /\b(?:0x|0X)|\.(?!\d)|\?/.test(expression)) fail('Use simple numeric courier loop arithmetic.');
    if ((expression.match(/\b\d+\b/g) ?? []).some(value => Number(value) > 10000)) fail('Use bounded courier counter arithmetic.');
    const names = expression.match(/[A-Za-z_]\w*/g) ?? [];
    for (const name of names) {
      if (initialize && new RegExp('^\\s*' + name + '\\s*=\\s*\\d+\\s*$').test(expression)) {
        if (reservedVariable.test(name) || this.variables.get(name)?.kind && this.variables.get(name).kind !== 'number') {
          fail('Loop counters must use ordinary numeric variables.');
        }
        this.variables.set(name, { kind: 'number' });
      }
      if (this.variables.get(name)?.kind !== 'number') fail('Arithmetic may use verified numeric counters only.');
    }
    if (!names.length && !/^[\d\s+*/%<>=!&|^~().-]+$/.test(expression)) fail('Invalid numeric arithmetic.');
    for (const loop of this.loops) {
      if (!loop.counter || !new RegExp('\\b' + loop.counter + '\\b').test(expression)) continue;
      if (!/(?:\+\+|--|[+*/%-]?=(?!=))/.test(expression)) continue;
      if (loop.kind !== 'while' || loop.depth !== this.depth || conditional
        || !new RegExp('^\\s*(?:' + loop.counter + '\\+\\+|\\+\\+' + loop.counter + '|' + loop.counter + '\\s*\\+=\\s*[1-9]\\d*)\\s*$').test(expression)) {
        fail('A wait-loop counter may only advance unconditionally toward its bound.');
      }
      loop.progress = true;
    }
  }

  assign(word, conditional) {
    const match = /^([A-Za-z_]\w*)=/.exec(word.raw);
    if (!match) return false;
    const name = match[1];
    if (reservedVariable.test(name) || name !== 'MAIL' && Object.hasOwn(this.options.env ?? {}, name)) fail('Courier commands cannot change interpreter or shell environment variables.');
    const valueWord = { ...word, raw: word.raw.slice(match[0].length), unquotedExpansion: false, glob: false,
      parts: word.parts.map(part => ({ ...part })) };
    valueWord.parts[0].value = valueWord.parts[0].value.slice(match[0].length);
    const value = this.wordValue(valueWord);
    const children = this.expansion(word);
    let binding = { kind: 'opaque' };
    if (this.isMail(valueWord)) binding = { kind: 'mail', value };
    else if (this.isTemporary(valueWord)) binding = { kind: 'temporary', value };
    else if (value !== undefined && /^\d+$/.test(value)) binding = { kind: 'number', value };
    else if (valueWord.parts.filter(part => part.type !== 'literal' || part.value).length === 1
      && valueWord.parts.some(part => part.type === 'arithmetic')) binding = { kind: 'number' };
    else if (valueWord.parts.filter(part => part.type !== 'literal' || part.value).length === 1
      && children.length === 1 && children[0].commands.length === 1 && children[0].commands[0] === 'mktemp'
      && children[0].tokens.every(token => token.type === 'word')) binding = { kind: 'temporary' };
    const previous = this.variables.get(name);
    if (name === 'MAIL' && binding.kind !== 'mail') fail('MAIL may point only to the verified transport script.');
    if (['mail', 'temporary', 'number'].includes(binding.kind) && (conditional || this.depth > 0)
      && (previous?.kind !== binding.kind || binding.kind !== 'number' && previous?.value !== binding.value)) {
      fail('Assign mail.py and temporary path variables unconditionally before control flow.');
    }
    if (['mail', 'temporary', 'number'].includes(previous?.kind) && previous.kind !== binding.kind
      || ['mail', 'temporary'].includes(previous?.kind) && previous.value !== binding.value) {
      fail('Verified courier variables cannot be reassigned to untrusted values.');
    }
    this.variables.set(name, binding);
    for (const loop of this.loops) {
      if (name !== loop.counter) continue;
      const increment = valueWord.parts.some(part => part.type === 'arithmetic'
        && new RegExp('^\\s*' + name + '\\s*\\+\\s*[1-9]\\d*\\s*$').test(part.value));
      if (loop.kind !== 'while' || loop.depth !== this.depth || conditional || !increment) {
        fail('A wait-loop counter may only advance unconditionally toward its bound.');
      }
      loop.progress = true;
    }
    return true;
  }

  redirect(operator, target) {
    if (!target || target.type !== 'word') fail('Missing courier redirection target.');
    this.expansion(target);
    const op = operator.replace(/^\d+/, '');
    if (['<<', '<<-', '<<<'].includes(op)) return;
    const value = this.wordValue(target);
    if (['>&', '<&'].includes(op) && /^\d+$/.test(value ?? '')) return;
    if (op === '<&' || !['<', '>', '>>', '<>', '>&', '&>', '&>>'].includes(op)) fail('Unsupported courier redirection.');
    if (value !== '/dev/null' && !this.isTemporary(target)) fail('Courier redirects must target /dev/null or canonical temporary paths.');
  }

  simple({ conditional = false, piped = false } = {}) {
    const words = [];
    let stdin = piped;
    while (this.index < this.tokens.length) {
      const token = this.tokens[this.index];
      if (token.type === 'operator') {
        if (separators.has(token.value) || [';;', ')'].includes(token.value)) break;
        if (!/^(?:\d*(?:<<<|<<-|<<|<>|>>|>&|<&|>|<)|&>>|&>)$/.test(token.value)) fail('Unsupported courier shell operator.');
        this.index++;
        this.redirect(token.value, this.tokens[this.index++]);
        if (/^(?:0)?</.test(token.value)) stdin = /^(?:0)?<<<$/.test(token.value);
      } else {
        if (token.type !== 'word') fail('Arithmetic commands must stand alone.');
        words.push(token);
        this.index++;
      }
    }
    const outgoingPipe = this.tokens[this.index]?.value === '|';
    this.conditional = conditional || piped || outgoingPipe;
    for (const word of words) this.expansion(word);
    let assigned = 0;
    while (assigned < words.length && this.assign(words[assigned], conditional || piped || outgoingPipe)) assigned++;
    if (assigned === words.length) return;
    if (assigned) fail('Place courier variable assignments in their own simple command.');
    const [commandWord, ...args] = words;
    const command = commandWord.value;
    if (commandWord.parts.some(part => part.type !== 'literal')) fail('Courier command names must be literal allowed programs.');
    if (!['[', '[[', 'test'].includes(command)) {
      for (const argument of args) {
        const value = this.wordValue(argument);
        const numeric = argument.parts.filter(part => part.type !== 'literal' || part.value);
        const numericExpansion = numeric.length === 1 && (numeric[0].type === 'arithmetic'
          || numeric[0].type === 'variable' && this.variables.get(numeric[0].value)?.kind === 'number');
        if (argument.glob || argument.unquotedExpansion && !numericExpansion
          && (value === undefined || /[\s*?[{]/.test(value))) fail('Quote courier arguments to prevent word splitting and pathname expansion.');
      }
    }
    this.commands.push(command);
    this.command(command, args, stdin);
  }

  command(command, args, stdin) {
    const values = args.map(word => this.wordValue(word));
    if (command === 'python3' || command === 'python') {
      if (!this.isMail(args[0]) || !mailOperations.has(values[1])) fail('Python may run only the verified mail.py with sessions, inbox, status, or send.');
      this.mailCount++;
      return;
    }
    if (command === 'printf') {
      const format = values[0] === '--' ? values[1] : values[0];
      if (format === undefined || format.startsWith('-')
        || format.replace(/%%|%[-+ #0]*\d*(?:\.\d+)?[sbdioxXuUfeEgGcq]/g, '').includes('%')) fail('Use a literal printf format without variable-writing options.');
      return;
    }
    if (command === 'echo' || command === 'true' || command === 'false') return;
    if (command === 'date') {
      if (!values.every(value => value !== undefined && (/^\+/.test(value)
        || /^(?:-u|--utc|--universal|-R|--rfc-email|-I(?:date|hours|minutes|seconds|ns)?|--iso-8601(?:=(?:date|hours|minutes|seconds|ns))?|--rfc-3339=(?:date|seconds|ns))$/.test(value)))) fail('Use date only to print a UTC check timestamp.');
      return;
    }
    if (command === 'sleep') {
      if (!values.length || !values.every(value => /^(?:\d+(?:\.\d+)?|\.\d+)[smh]?$/.test(value ?? '') && parseFloat(value) <= 3600)) fail('Use a bounded numeric sleep interval.');
      return;
    }
    if (command === 'seq') {
      if (values.length < 1 || values.length > 3 || !values.every(value => number.test(value ?? '') && Math.abs(Number(value)) <= 10000)) fail('Use bounded numeric seq loop counters.');
      if (values.length === 3 && Number(values[1]) === 0) fail('seq needs a nonzero increment.');
      return;
    }
    if (command === 'mktemp') { this.mktemp(args); return; }
    if (command === 'rm' || command === 'cat') {
      let options = true;
      for (const word of args) {
        const value = this.wordValue(word);
        if (options && value === '--') { options = false; continue; }
        if (options && command === 'rm' && value === '-f' || command === 'cat' && value === '-') continue;
        if (value?.startsWith('-') || !this.isTemporary(word)) fail(command + ' may use canonical temporary paths only, with no recursive options.');
      }
      return;
    }
    if (command === 'grep') { this.grep(args, stdin); return; }
    if (['[', '[[', 'test'].includes(command)) { this.test(command, args); return; }
    if (command === 'set') {
      if (!values.length || !values.every(value => /^(?:-[eufoE]+|pipefail|--)$/.test(value ?? ''))) fail('Use set only for safe error-handling flags.');
      return;
    }
    if (['break', 'continue', 'exit'].includes(command)) {
      if (args.length > 1 || values.some(value => !/^\d+$/.test(value ?? ''))) fail('Use literal numeric control-flow arguments.');
      if (command === 'continue' && this.loops.some(loop => loop.counter)) fail('Counter wait loops must reach their bounded increment.');
      return;
    }
    fail('Courier Bash allows only mail.py transport and bounded polling helpers. Blocked ' + command + '.');
  }

  mktemp(args) {
    let directory;
    let template;
    let options = true;
    for (let i = 0; i < args.length; i++) {
      const value = this.wordValue(args[i]);
      if (options && value === '--') { options = false; continue; }
      if (options && (value === '-d' || value === '--directory')) continue;
      if (options && (value === '-p' || value === '--tmpdir')) {
        if (!args[++i] || !this.isTemporary(args[i])) fail('mktemp -p must use a canonical temporary directory.');
        directory = this.wordValue(args[i]);
      } else if (options && value?.startsWith('--tmpdir=')) {
        const candidate = literal(value.slice(9));
        if (!this.isTemporary(candidate)) fail('mktemp --tmpdir must use a canonical temporary directory.');
        directory = candidate.value;
      } else {
        if (template || value === undefined || value.startsWith('-')) fail('Unsupported mktemp option.');
        template = args[i];
      }
    }
    if (!template) {
      if (!directory && !this.isTemporary(literal(this.options.env?.TMPDIR || '/tmp'))) fail('Default mktemp must use a genuine temporary directory.');
      return;
    }
    const value = this.wordValue(template);
    if (directory && value && !template.glob && !value.includes('/') && !value.includes('..')) return;
    if (!this.isTemporary(template)) fail('mktemp templates must be under a canonical temporary directory.');
  }

  grep(args, stdin) {
    if (!stdin) fail('grep may inspect stdin from a pipe or herestring only.');
    let pattern = false;
    let options = true;
    for (let i = 0; i < args.length; i++) {
      const value = this.wordValue(args[i]);
      if (args[i].unquotedExpansion || args[i].glob) fail('Quote grep patterns to preserve a single stdin operand.');
      if (options && value === '--') { options = false; continue; }
      if (options && (value === '-e' || value === '--regexp')) {
        if (!args[++i]) fail('Missing grep pattern.');
        if (args[i].unquotedExpansion || args[i].glob) fail('Quote grep patterns to preserve a single stdin operand.');
        pattern = true;
        continue;
      }
      if (options && value?.startsWith('--regexp=')) { pattern = true; continue; }
      if (options && value?.startsWith('-')) {
        if (!/^-[qEFGinivocwxsahH]+$/.test(value)) fail('grep file-reading and recursive options are forbidden.');
        continue;
      }
      if (pattern || value === undefined && options) fail('grep may have a pattern and no file operands.');
      pattern = true;
    }
    if (!pattern) fail('Missing grep stdin pattern.');
  }

  test(command, args) {
    const words = [...args];
    if (command !== 'test' && this.wordValue(words.pop()) !== (command === '[' ? ']' : ']]')) fail('Unterminated courier test.');
    if (words.some(word => ['-v', '-R'].includes(this.wordValue(word)))) fail('Shell variable introspection is outside courier transport.');
    for (let i = 0; i < words.length - 1; i++) {
      if (/^-[abcdefghkLNOprSstuwx]$/.test(this.wordValue(words[i]) ?? '') && !this.isTemporary(words[i + 1])) {
        fail('File tests may inspect temporary transport paths only.');
      }
    }
    for (let i = 0; i < words.length; i++) {
      if (!/^-?(?:eq|ne|lt|le|gt|ge)$/.test(this.wordValue(words[i]) ?? '')) continue;
      for (const word of [words[i - 1], words[i + 1]]) {
        const value = this.wordValue(word);
        const variable = word?.parts.filter(part => part.type !== 'literal' || part.value);
        if (!number.test(value ?? '') && !(variable?.length === 1 && variable[0].type === 'variable'
          && this.variables.get(variable[0].value)?.kind === 'number')) fail('Numeric [[ tests require verified numeric counters.');
      }
    }
  }

  consume(value) {
    if (!keyword(this.tokens[this.index], value)) fail('Expected courier shell keyword ' + value + '.');
    this.index++;
  }

  skipLines() {
    while ([';', '\n'].includes(this.tokens[this.index]?.value)) this.index++;
  }

  forLoop() {
    this.consume('for');
    const token = this.tokens[this.index++];
    let counter;
    if (token?.type === 'arithmetic') {
      const pieces = token.value.split(';');
      const init = /^\s*([A-Za-z_]\w*)\s*=\s*(\d+)\s*$/.exec(pieces[0]);
      if (pieces.length !== 3 || !init || !new RegExp('^\\s*' + init[1] + '\\s*<=?\\s*\\d+\\s*$').test(pieces[1])
        || !new RegExp('^\\s*(?:' + init[1] + '\\+\\+|\\+\\+' + init[1] + '|' + init[1] + '\\s*\\+=\\s*[1-9]\\d*)\\s*$').test(pieces[2])) fail('Use a bounded increasing arithmetic for loop.');
      this.arithmetic(pieces[0], { initialize: true });
      this.arithmetic(pieces[1]);
      this.arithmetic(pieces[2]);
      counter = init[1];
    } else {
      if (token?.type !== 'word' || !/^[A-Za-z_]\w*$/.test(token.raw) || reservedVariable.test(token.raw)
        || token.raw === 'MAIL' || Object.hasOwn(this.options.env ?? {}, token.raw)) fail('Use an ordinary numeric for-loop variable.');
      counter = token.raw;
      if (this.variables.has(counter) && this.variables.get(counter).kind !== 'number') fail('A loop cannot overwrite a verified path variable.');
      this.consume('in');
      let count = 0;
      while (this.tokens[this.index]?.type === 'word') {
        const item = this.tokens[this.index++];
        const children = this.expansion(item);
        const value = this.wordValue(item);
        if (!/^\d+$/.test(value ?? '') && !/^\{\d+\.\.\d+\}$/.test(value ?? '')
          && !(children.length === 1 && children[0].commands.length === 1 && children[0].commands[0] === 'seq')) fail('Use a finite numeric list or seq in courier for loops.');
        if (value?.startsWith('{') && (value.match(/\d+/g) ?? []).some(bound => Number(bound) > 10000)) fail('Use bounded numeric brace ranges.');
        count++;
      }
      if (!count) fail('A courier for loop needs a bounded iteration list.');
      this.variables.set(counter, { kind: 'number' });
    }
    this.skipLines();
    this.consume('do');
    this.depth++;
    if (this.loops.some(loop => loop.counter === counter)) fail('Nested loops must use separate counter variables.');
    this.loops.push({ depth: this.depth, counter: token?.type === 'arithmetic' ? counter : undefined, kind: 'for' });
    this.list(new Set(['done']));
    this.loops.pop();
    this.depth--;
    this.consume('done');
  }

  whileLoop() {
    const until = keyword(this.tokens[this.index], 'until');
    this.index++;
    const start = this.index;
    this.list(new Set(['do']), { conditional: true });
    const condition = this.tokens.slice(start, this.index).filter(token => ![';', '\n'].includes(token.value)).map(token => token.value).join(' ');
    const match = /^(?:\[|\[\[|test) \$\{([A-Za-z_]\w*)\} -(lt|le|ge|gt) (\d+)(?: \]| \]\])?$/.exec(condition);
    if (!match || Number(match[3]) > 10000 || this.variables.get(match[1])?.kind !== 'number'
      || !(until ? ['ge', 'gt'] : ['lt', 'le']).includes(match[2])) fail('Use a bounded numeric counter condition for courier wait loops.');
    this.consume('do');
    this.depth++;
    const loop = { counter: match[1], depth: this.depth, progress: false, kind: 'while' };
    this.loops.push(loop);
    this.list(new Set(['done']));
    this.loops.pop();
    this.depth--;
    this.consume('done');
    if (!loop.progress) fail('A courier while/until loop needs an unconditional positive counter increment.');
  }

  ifBlock() {
    this.index++;
    this.depth++;
    this.list(new Set(['then']), { conditional: true });
    this.consume('then');
    this.list(new Set(['elif', 'else', 'fi']));
    while (keyword(this.tokens[this.index], 'elif')) {
      this.index++;
      this.list(new Set(['then']), { conditional: true });
      this.consume('then');
      this.list(new Set(['elif', 'else', 'fi']));
    }
    if (keyword(this.tokens[this.index], 'else')) {
      this.index++;
      this.list(new Set(['fi']));
    }
    this.consume('fi');
    this.depth--;
  }

  caseBlock() {
    this.consume('case');
    const subject = this.tokens[this.index++];
    if (subject?.type !== 'word') fail('Missing case subject.');
    this.expansion(subject);
    this.consume('in');
    this.depth++;
    this.skipLines();
    while (!keyword(this.tokens[this.index], 'esac')) {
      let patterns = 0;
      if (this.tokens[this.index]?.value === '(') this.index++;
      while (this.tokens[this.index]?.value !== ')') {
        const token = this.tokens[this.index++];
        if (!token || token.type !== 'word' && token.value !== '|') fail('Unsupported case pattern.');
        if (token.type === 'word') { this.expansion(token); patterns++; }
      }
      if (!patterns) fail('Missing case pattern.');
      this.index++;
      this.list(new Set(['esac']), {}, ';;');
      if (this.tokens[this.index]?.value === ';;') this.index++;
      else if (!keyword(this.tokens[this.index], 'esac')) fail('Expected case terminator.');
      this.skipLines();
    }
    this.consume('esac');
    this.depth--;
  }

  list(stop = new Set(), context = {}, stopOperator) {
    let conditional = context.conditional === true;
    let piped = false;
    while (this.index < this.tokens.length) {
      this.skipLines();
      const token = this.tokens[this.index];
      if (!token || token.value === stopOperator || stop.has(token.raw)) return;
      if (keyword(token, 'for')) this.forLoop();
      else if (keyword(token, 'while') || keyword(token, 'until')) this.whileLoop();
      else if (keyword(token, 'if')) this.ifBlock();
      else if (keyword(token, 'case')) this.caseBlock();
      else if (token.type === 'arithmetic') { this.arithmetic(token.value, { conditional }); this.index++; }
      else this.simple({ conditional, piped });
      const next = this.tokens[this.index];
      if (!next || next.value === stopOperator || stop.has(next.raw)) return;
      if (!separators.has(next.value)) fail('Unsupported or incomplete courier shell grammar.');
      conditional = context.conditional === true || ['&&', '||'].includes(next.value);
      piped = next.value === '|';
      this.index++;
    }
  }
}

export function validateShell(command, resolvedOptions) {
  if (typeof command !== 'string' || !command.trim()) return { block: true, reason: 'Courier Bash requires a non-empty mail.py transport command.' };
  try {
    const validator = new CourierShell(command, resolvedOptions);
    validator.list();
    if (validator.index !== validator.tokens.length) fail('Unsupported courier shell grammar.');
    if (!validator.mailCount) fail('Every courier Bash call must contain a verified mail.py transport invocation.');
  } catch (error) {
    return { block: true, reason: error.message };
  }
}
