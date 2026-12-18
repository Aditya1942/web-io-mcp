/**
 * Minimal, dependency-free glob → RegExp compiler.
 *
 * Supports: `**` (any number of path segments), `*` (within a segment), `?`,
 * `{a,b}` alternation (nestable), and `[...]` / `[!...]` character classes.
 * Paths are always matched in POSIX form (forward slashes).
 */
const cache = new Map<string, RegExp>();

function escapeRegex(ch: string): string {
  return /[\\^$.*+?()[\]{}|/]/.test(ch) ? `\\${ch}` : ch;
}

export function globToRegExp(glob: string, opts: { caseInsensitive?: boolean } = {}): RegExp {
  const key = `${opts.caseInsensitive ? "i" : "s"}:${glob}`;
  const cached = cache.get(key);
  if (cached) return cached;

  let re = "";
  let braceDepth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // `**`
        const prevIsBoundary = i === 0 || glob[i - 1] === "/";
        let j = i + 2;
        const nextIsSlash = glob[j] === "/";
        if (prevIsBoundary && nextIsSlash) {
          // `**/` → zero or more directories
          re += "(?:[^/]*/)*";
          i = j; // skip the slash too
        } else if (prevIsBoundary && j >= glob.length) {
          // trailing `**` → anything
          re += ".*";
          i = j - 1;
        } else {
          re += "[^/]*";
          i = j - 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if (c === "[") {
      const close = glob.indexOf("]", i + 2);
      if (close === -1) {
        re += "\\[";
      } else {
        let body = glob.slice(i + 1, close);
        if (body.startsWith("!")) body = `^${body.slice(1)}`;
        re += `[${body.replace(/\\/g, "\\\\")}]`;
        i = close;
      }
    } else if (c === "{") {
      braceDepth++;
      re += "(?:";
    } else if (c === "}" && braceDepth > 0) {
      braceDepth--;
      re += ")";
    } else if (c === "," && braceDepth > 0) {
      re += "|";
    } else if (c === "\\" && i + 1 < glob.length) {
      re += escapeRegex(glob[++i]!);
    } else {
      re += escapeRegex(c);
    }
  }
  while (braceDepth-- > 0) re += ")";

  const compiled = new RegExp(`^${re}$`, opts.caseInsensitive ? "i" : "");
  cache.set(key, compiled);
  return compiled;
}

/**
 * Test a POSIX relative path against a glob. Patterns without a `/` match the
 * basename at any depth (like .gitignore), so `*.ts` finds `src/a/b.ts`.
 */
export function matchGlob(relPath: string, glob: string, opts: { caseInsensitive?: boolean } = {}): boolean {
  const pattern = glob.startsWith("./") ? glob.slice(2) : glob;
  if (!pattern.includes("/")) {
    const base = relPath.slice(relPath.lastIndexOf("/") + 1);
    return globToRegExp(pattern, opts).test(base);
  }
  return globToRegExp(pattern, opts).test(relPath);
}
