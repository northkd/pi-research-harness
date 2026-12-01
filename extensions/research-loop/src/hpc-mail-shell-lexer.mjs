// Keep expansion boundaries intact so callers can validate operands without evaluating shell text.
const operatorPattern = /^(?:\d*(?:<<<|<<-|<<|<>|>>|>&|<&|>|<)|&>>|&>|;;&|;;|;&|&&|\|\||\|&|[;|&()])/;

function arithmetic(source, start) {
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    if (source[i] === '(') depth++;
    if (source[i] !== ')') continue;
    if (depth) depth--;
    else if (source[i + 1] === ')') return { value: source.slice(start, i), end: i + 2 };
    else throw new Error('Malformed shell arithmetic.');
  }
  throw new Error('Unterminated shell arithmetic.');
}

function substitution(source, start) {
  let depth = 0;
  let quote = '';
  for (let i = start; i < source.length; i++) {
    const char = source[i];
    if (quote === "'") {
      if (char === "'") quote = '';
      continue;
    }
    if (char === '\\') { i++; continue; }
    if (char === '`') throw new Error('Use $(...) with allowed transport commands instead of backticks.');
    if (char === '"') { quote = quote === '"' ? '' : '"'; continue; }
    if (!quote && char === "'") { quote = "'"; continue; }
    if (source.startsWith('$((', i)) { i = arithmetic(source, i + 3).end - 1; continue; }
    if (source.startsWith('$(', i)) { i = substitution(source, i + 2).end - 1; continue; }
    if (quote) continue;
    if (char === '#' && (i === start || /[ \t\r\n;|&()]/.test(source[i - 1]))) {
      const end = source.indexOf('\n', i);
      if (end < 0) throw new Error('Unterminated command substitution.');
      i = end;
      continue;
    }
    if (source.startsWith('<<', i)) throw new Error('Place literal heredocs outside command substitutions.');
    if (char === '(') depth++;
    if (char === ')') {
      if (!depth) return { value: source.slice(start, i), end: i + 1 };
      depth--;
    }
  }
  throw new Error('Unterminated command substitution.');
}

function word(source, start) {
  let i = start;
  const parts = [];
  let unquotedExpansion = false;
  let glob = false;
  function literal(value) {
    if (parts.at(-1)?.type === 'literal') parts.at(-1).value += value;
    else parts.push({ type: 'literal', value });
  }
  function expansion(quoted = false) {
    unquotedExpansion ||= !quoted;
    if (/[@*\-\[]/.test(source[i + 1] ?? '')) {
      throw new Error('Positional-list and legacy arithmetic expansions are outside courier commands.');
    }
    if (source.startsWith('$((', i)) {
      const result = arithmetic(source, i + 3);
      parts.push({ type: 'arithmetic', value: result.value, quoted });
      i = result.end;
      return;
    }
    if (source.startsWith('$(', i)) {
      const result = substitution(source, i + 2);
      parts.push({ type: 'substitution', value: result.value, quoted });
      i = result.end;
      return;
    }
    if (source[i + 1] === "'" || source[i + 1] === '"') {
      throw new Error('Use ordinary single or double quotes for courier commands.');
    }
    if (source[i + 1] === '{') {
      const end = source.indexOf('}', i + 2);
      if (end < 0) throw new Error('Unterminated shell variable.');
      const name = source.slice(i + 2, end);
      if (!/^(?:[A-Za-z_]\w*|[0-9?$#!])$/.test(name)) {
        throw new Error('Only direct ${NAME} variable expansion is allowed.');
      }
      parts.push({ type: 'variable', value: name, quoted });
      i = end + 1;
      return;
    }
    const match = /^(?:[A-Za-z_]\w*|[0-9?$#!])/.exec(source.slice(i + 1));
    if (match) {
      parts.push({ type: 'variable', value: match[0], quoted });
      i += match[0].length + 1;
    } else { literal('$'); i++; }
  }
  while (i < source.length && !/[ \t\n;|&()<>]/.test(source[i])) {
    const char = source[i];
    if (char === '\r') throw new Error('Use LF line endings outside quoted message data.');
    if (char === '\\') {
      if (i + 1 >= source.length) throw new Error('Unterminated shell escape.');
      if (source[i + 1] !== '\n') literal(source[i + 1]);
      i += 2;
      continue;
    }
    if (char === '`') throw new Error('Use $(...) with allowed transport commands instead of backticks.');
    if (char === "'") {
      const end = source.indexOf("'", i + 1);
      if (end < 0) throw new Error('Unterminated single quote.');
      literal(source.slice(i + 1, end));
      i = end + 1;
      continue;
    }
    if (char === '"') {
      literal('');
      i++;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === '`') throw new Error('Use $(...) with allowed transport commands instead of backticks.');
        if (source[i] === '$') { expansion(true); continue; }
        if (source[i] === '\\' && /[$`"\\\n]/.test(source[i + 1] ?? '')) {
          if (source[i + 1] !== '\n') literal(source[i + 1]);
          i += 2;
          continue;
        }
        literal(source[i++]);
      }
      if (source[i] !== '"') throw new Error('Unterminated double quote.');
      i++;
      continue;
    }
    if (char === '$') { expansion(); continue; }
    if (/[*?[{]/.test(char)) glob = true;
    literal(char);
    i++;
  }
  if (i === start) throw new Error('Unsupported shell syntax.');
  return {
    token: {
      type: 'word', raw: source.slice(start, i),
      value: parts.map(part => part.type === 'literal' ? part.value
        : part.type === 'variable' ? '${' + part.value + '}'
          : part.type === 'arithmetic' ? '$((' + part.value + '))' : '$(' + part.value + ')').join(''),
      parts, unquotedExpansion, glob,
    },
    end: i,
  };
}

function validateHeredocBody(body, heredoc) {
  if (heredoc.literal) return;
  if (/`|\$\(/.test(body)) {
    throw new Error("Use a single-quoted <<'EOF' heredoc for literal message bodies containing expansions.");
  }
  if (heredoc.doubleQuoted) return;
  if (/\\\n/.test(body)) {
    throw new Error("Use a single-quoted <<'EOF' heredoc for message bodies containing line continuations.");
  }
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\') { i++; continue; }
    if (body[i] !== '$') continue;
    if (body[i + 1] === '[') throw new Error('Legacy arithmetic is outside courier heredocs.');
    if (body[i + 1] !== '{') continue;
    const end = body.indexOf('}', i + 2);
    const name = end < 0 ? '' : body.slice(i + 2, end);
    if (!/^(?:[A-Za-z_]\w*|[0-9?$#!@*\-])$/.test(name)) {
      throw new Error("Use a single-quoted <<'EOF' heredoc for complex parameter syntax.");
    }
    i = end;
  }
}

export function tokenizeShell(source) {
  if (typeof source !== 'string' || source.includes('\0')) throw new Error('Expected shell text without NUL bytes.');
  const tokens = [];
  const heredocs = [];
  let delimiterOperator;
  let i = 0;
  while (i < source.length) {
    if (source.startsWith('\\\n', i)) { i += 2; continue; }
    if (/[ \t]/.test(source[i])) { i++; continue; }
    if (source[i] === '\r') throw new Error('Use LF line endings outside quoted message data.');
    if (source[i] === '#') {
      const end = source.indexOf('\n', i);
      i = end < 0 ? source.length : end;
      continue;
    }
    if (source[i] === '\n') {
      if (delimiterOperator) throw new Error('Missing heredoc delimiter.');
      tokens.push({ type: 'operator', value: '\n', raw: '\n' });
      i++;
      for (const heredoc of heredocs.splice(0)) {
        let body = '';
        let found = false;
        while (i < source.length) {
          const end = source.indexOf('\n', i);
          const lineEnd = end < 0 ? source.length : end;
          const line = source.slice(i, lineEnd);
          i = end < 0 ? source.length : end + 1;
          if ((heredoc.tabs ? line.replace(/^\t+/, '') : line) === heredoc.delimiter) {
            found = true;
            break;
          }
          body += line + '\n';
        }
        if (!found) throw new Error('Unterminated heredoc.');
        validateHeredocBody(body, heredoc);
      }
      continue;
    }
    if (source.startsWith('<(', i) || source.startsWith('>(', i)) {
      throw new Error('Process substitutions are outside courier transport commands.');
    }
    if (source.startsWith('((', i)) {
      const result = arithmetic(source, i + 2);
      tokens.push({ type: 'arithmetic', value: result.value, raw: source.slice(i, result.end) });
      i = result.end;
      continue;
    }
    const operator = operatorPattern.exec(source.slice(i));
    if (operator) {
      if (delimiterOperator) throw new Error('Missing heredoc delimiter.');
      tokens.push({ type: 'operator', value: operator[0], raw: operator[0] });
      if (/^\d*<<-?$/.test(operator[0])) delimiterOperator = operator[0];
      i += operator[0].length;
      continue;
    }
    const result = word(source, i);
    tokens.push(result.token);
    i = result.end;
    if (delimiterOperator) {
      const raw = result.token.raw;
      if (!/^[A-Za-z0-9_]+$/.test(result.token.value)
        || result.token.parts.some(part => part.type !== 'literal')) {
        throw new Error('Use a simple literal heredoc delimiter such as EOF.');
      }
      heredocs.push({
        delimiter: result.token.value, tabs: delimiterOperator.endsWith('-'),
        literal: /^'[^']+'$/.test(raw) || /^\\[A-Za-z0-9_]+$/.test(raw),
        doubleQuoted: /^"[^"]+"$/.test(raw),
      });
      delimiterOperator = undefined;
    }
  }
  if (delimiterOperator || heredocs.length) throw new Error('Unterminated heredoc.');
  return tokens;
}
