import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function courierPaths(options) {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const agentDir = options.agentDir ?? env.PI_CODING_AGENT_DIR ?? path.join(homeDir, '.pi', 'agent');
  const skillDir = options.skillDir ?? path.join(agentDir, 'skills', 'hpc-mail');
  const mailScriptPath = options.mailScriptPath ?? path.join(skillDir, 'scripts', 'mail.py');
  return { ...options, env, homeDir, agentDir, skillDir, mailScriptPath, tmpDir: options.tmpDir ?? tmpdir() };
}

// Resolve a missing leaf through its closest existing parent. An existing but
// unresolvable entry (including a dangling link) must fail closed.
function canonicalTarget(target) {
  const suffix = [];
  let current = target;
  for (;;) {
    try {
      lstatSync(current);
    } catch (error) {
      const parent = path.dirname(current);
      if (error.code !== 'ENOENT' || current === parent) throw error;
      suffix.unshift(path.basename(current));
      current = parent;
      continue;
    }
    return path.join(realpathSync(current), ...suffix);
  }
}

export function isWithinDirectory(target, root) {
  if (!path.isAbsolute(target) || target.split(path.sep).includes('..')) return false;
  try {
    const relative = path.relative(realpathSync(root), canonicalTarget(target));
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  } catch { return false; }
}

// A checkout or home can itself live in /tmp (including in tests and in CI).
// Mail scratch access must not grant access to that tree through a link.
export function isTemporaryTarget(target, options, roots = [options.tmpDir]) {
  return roots.some(root => isWithinDirectory(target, root)
    && ![options.homeDir, options.cwd ?? process.cwd()].some(protectedDir =>
      isWithinDirectory(protectedDir, root) && !isWithinDirectory(root, protectedDir)
      && isWithinDirectory(target, protectedDir)));
}

export function validateRead(rawPath, cwd, { homeDir, skillDir, tmpDir }) {
  try {
    if (typeof rawPath === 'string' && rawPath.trim()) {
      let target = rawPath.replace(/^@/, '').replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, ' ');
      // Check traversal before path.resolve / URL normalization can remove it.
      const spelling = target.startsWith('file://') ? decodeURIComponent(target) : target;
      if (target && !spelling.split('/').includes('..')) {
        if (target.startsWith('file://')) target = fileURLToPath(target);
        if (target === '~' || target.startsWith('~/')) target = path.join(homeDir, target.slice(2));
        target = path.resolve(cwd, target);
        const allowed = file => isWithinDirectory(file, skillDir) || isTemporaryTarget(file, { homeDir, tmpDir, cwd });
        if (allowed(target)) {
          if (existsSync(target)) return;
          // Pi's read tool also tries alternate spellings of a missing file.
          const nfd = target.normalize('NFD');
          const alternative = [target.replace(/ (AM|PM)\./gi, '\u202f$1.'), nfd,
            target.replaceAll("'", '’'), nfd.replaceAll("'", '’')].find(existsSync);
          if (!alternative || allowed(alternative)) return;
        }
      }
    }
  } catch { /* Invalid file URLs and filesystem errors are denied. */ }
  return { block: true, reason: 'The courier may read only the hpc-mail skill directory and temporary message files.' };
}
