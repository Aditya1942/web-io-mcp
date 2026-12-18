import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Config, ProjectRoot } from "../config.js";
import { matchGlob } from "../util/glob.js";

export class SandboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxError";
  }
}

export interface ResolveOptions {
  /** Throw if the target does not exist (default false). */
  mustExist?: boolean;
  /** Permit the target to be an allowed root itself (default false). */
  allowRoot?: boolean;
  /** Alias of the root used to resolve relative paths when several roots exist. */
  root?: string;
  /** Extra checks for mutating operations (e.g. never write inside `.git/`). */
  forWrite?: boolean;
  /** Skip the sensitive-file deny list (used for directory listings only). */
  skipDenyCheck?: boolean;
}

export interface SafePath {
  /** Real, absolute path (symlinks resolved for the existing portion). */
  absolute: string;
  /** The allowed root containing this path. */
  root: ProjectRoot;
  /** POSIX-style path relative to the root ("" for the root itself). */
  relative: string;
  /** `alias:relative` display form; never leaks paths outside the root. */
  display: string;
  exists: boolean;
}

const ALIAS_REF = /^([A-Za-z0-9._-]+):(.*)$/s;

/**
 * Name patterns broad enough to hit ordinary code (`useSecret.ts`). They match any
 * path segment, but are skipped for files with a source-code extension.
 */
export const BROAD_DENY_PATTERNS: ReadonlySet<string> = new Set(["*secret*", "*secrets*"]);

/** Source/doc files never blocked by the broad patterns. Config/data formats (json, yaml, env, sh) are not exempt. */
const SOURCE_EXTENSIONS =
  /\.(?:[cm]?[jt]sx?|py|pyi|go|rs|java|kt|kts|scala|swift|rb|php|cs|c|h|cc|cpp|hpp|m|mm|dart|vue|svelte|astro|md|mdx|css|scss|less|html)$/;

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

/** Boundary-safe containment: `/a/bar2` is NOT inside `/a/bar`. */
export function isInside(child: string, parent: string, allowEqual: boolean): boolean {
  if (child === parent) return allowEqual;
  const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep;
  return child.startsWith(prefix);
}

export class Sandbox {
  readonly roots: ProjectRoot[];
  private readonly denyPatterns: string[];

  constructor(private readonly config: Config) {
    this.roots = config.roots;
    this.denyPatterns = config.denyPatterns;
  }

  /** Resolve a root reference (alias, absolute root path) or the sole root. */
  getRoot(ref?: string): ProjectRoot {
    if (!ref) {
      if (this.roots.length === 1) return this.roots[0]!;
      throw new SandboxError(
        `Multiple roots are configured; specify one of: ${this.roots.map((r) => r.alias).join(", ")}.`,
      );
    }
    const trimmed = ref.trim().replace(/:$/, "");
    const byAlias = this.roots.find((r) => r.alias === trimmed);
    if (byAlias) return byAlias;
    const resolved = path.resolve(trimmed);
    const byPath = this.roots.find((r) => r.path === resolved);
    if (byPath) return byPath;
    throw new SandboxError(
      `Unknown root "${ref}". Available roots: ${this.roots.map((r) => r.alias).join(", ")}.`,
    );
  }

  /** Find the allowed root that contains an absolute real path, if any. */
  rootFor(absReal: string): ProjectRoot | undefined {
    // Longest match first so nested roots resolve to the most specific one.
    return [...this.roots]
      .sort((a, b) => b.path.length - a.path.length)
      .find((r) => isInside(absReal, r.path, true));
  }

  /** Turn user input into an absolute lexical path (no symlink resolution yet). */
  private toAbsolute(input: string, rootHint?: string): string {
    const raw = input.trim();
    if (raw.includes("\0")) throw new SandboxError("Path contains a null byte.");

    if (path.isAbsolute(raw)) return path.resolve(raw);

    const aliasMatch = ALIAS_REF.exec(raw);
    if (aliasMatch) {
      const root = this.roots.find((r) => r.alias === aliasMatch[1]);
      if (root) return path.resolve(root.path, aliasMatch[2] || ".");
      if (!rootHint && this.roots.length > 1) {
        throw new SandboxError(
          `Unknown project alias "${aliasMatch[1]}". Available: ${this.roots.map((r) => r.alias).join(", ")}.`,
        );
      }
    }

    const root = this.getRoot(rootHint);
    return path.resolve(root.path, raw === "" ? "." : raw);
  }

  /**
   * Resolve real path, following symlinks. For a non-existent target, the nearest
   * existing ancestor is realpath'd and the remaining segments are appended, so a
   * symlinked parent directory cannot be used to escape the sandbox.
   */
  private async realResolve(abs: string): Promise<{ real: string; exists: boolean }> {
    try {
      return { real: await fs.realpath(abs), exists: true };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
    }

    // A dangling symlink at the leaf would let a write follow it anywhere.
    try {
      const st = await fs.lstat(abs);
      if (st.isSymbolicLink()) {
        throw new SandboxError("Refusing to operate on a dangling symbolic link.");
      }
    } catch (err) {
      if (err instanceof SandboxError) throw err;
    }

    const tail: string[] = [];
    let current = abs;
    for (;;) {
      const parent = path.dirname(current);
      tail.unshift(path.basename(current));
      if (parent === current) throw new SandboxError("Could not resolve any existing parent directory.");
      current = parent;
      try {
        const realParent = await fs.realpath(current);
        return { real: path.join(realParent, ...tail), exists: false };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      }
    }
  }

  /**
   * True when the POSIX relative path matches a sensitive-file deny pattern.
   * Matching is case-insensitive. Patterns without "/" match the file name;
   * patterns with "/" match a path suffix. Broad name patterns (`*secret*`)
   * also match any directory segment (`secrets/prod.yaml`) but never apply to
   * source files, so `src/useSecret.ts` stays readable. With `isDirectory`, broad
   * patterns are not applied to the directory's own name (its files still are).
   */
  isDenied(relPosix: string, opts: { isDirectory?: boolean } = {}): boolean {
    if (this.denyPatterns.length === 0 || relPosix === "") return false;
    const rel = relPosix.replace(/^\.\//, "").replace(/\/+$/, "");
    const lower = rel.toLowerCase();
    const segments = lower.split("/");
    const base = segments[segments.length - 1]!;
    // A directory itself is never caught by broad patterns: its files are checked one by one.
    if (opts.isDirectory) segments.pop();
    const sourceFile = !opts.isDirectory && SOURCE_EXTENSIONS.test(base);
    for (const pattern of this.denyPatterns) {
      const pat = pattern.toLowerCase();
      if (pat.includes("/")) {
        if (lower === pat || lower.endsWith(`/${pat}`) || matchGlob(lower, pat, { caseInsensitive: true })) return true;
        continue;
      }
      if (BROAD_DENY_PATTERNS.has(pat)) {
        if (sourceFile) continue;
        if (segments.some((seg) => matchGlob(seg, pat, { caseInsensitive: true }))) return true;
        continue;
      }
      if (matchGlob(base, pat, { caseInsensitive: true })) return true;
    }
    return false;
  }

  /** Throw a SandboxError when a root-relative path is on the deny list. */
  assertAllowed(relPosix: string, display = relPosix): void {
    if (this.isDenied(relPosix)) {
      throw new SandboxError(
        `Access denied: "${display}" matches a sensitive-file pattern (set MCP_ALLOW_SENSITIVE=true to override).`,
      );
    }
  }

  /** Deny patterns that are safe to pass to git as `:(exclude)` pathspecs (no source-file exemption). */
  strictDenyPatterns(): string[] {
    return this.denyPatterns.filter((p) => !BROAD_DENY_PATTERNS.has(p.toLowerCase()));
  }

  /** Resolve several paths with the same options; fails on the first refused one. */
  async resolveMany(inputs: string[], options: ResolveOptions = {}): Promise<SafePath[]> {
    const out: SafePath[] = [];
    for (const input of inputs) out.push(await this.resolveSafePath(input, options));
    return out;
  }

  async resolveSafePath(inputPath: string, options: ResolveOptions = {}): Promise<SafePath> {
    if (typeof inputPath !== "string") throw new SandboxError("Path must be a string.");
    const lexical = this.toAbsolute(inputPath, options.root);

    // The lexical root may be undefined for aliased system paths (e.g. macOS /tmp →
    // /private/tmp); the realpath check below is the authoritative boundary test.
    const lexicalRoot = this.rootFor(lexical);

    const { real, exists } = await this.realResolve(lexical);
    const root = this.rootFor(real);
    if (!root) {
      throw new SandboxError(
        lexicalRoot
          ? `Access denied: "${inputPath}" resolves (via symlink) outside the allowed roots.`
          : `Access denied: "${inputPath}" is outside the allowed roots.`,
      );
    }
    if (real === root.path && !options.allowRoot) {
      throw new SandboxError("This operation cannot target a project root directory itself.");
    }
    if (options.mustExist && !exists) {
      throw new SandboxError(`Not found: ${inputPath}`);
    }

    const relative = toPosix(path.relative(root.path, real));
    const lexicalRel = lexicalRoot ? toPosix(path.relative(lexicalRoot.path, lexical)) : relative;

    const denied = async (): Promise<boolean> => {
      if (!this.isDenied(relative) && !this.isDenied(lexicalRel)) return false;
      // Only a denied path pays for the stat that grants the directory exemption.
      const isDirectory = exists && (await fs.stat(real).then((st) => st.isDirectory(), () => false));
      return !isDirectory || this.isDenied(relative, { isDirectory }) || this.isDenied(lexicalRel, { isDirectory });
    };
    if (!options.skipDenyCheck && (await denied())) {
      throw new SandboxError(
        `Access denied: "${inputPath}" matches a sensitive-file pattern (set MCP_ALLOW_SENSITIVE=true to override).`,
      );
    }
    if (options.forWrite) {
      const segments = relative.split("/");
      // Case-insensitive: macOS and Windows open `.Git` as `.git`.
      if (segments.some((s) => s.toLowerCase() === ".git")) {
        throw new SandboxError("Writes inside .git directories are not allowed.");
      }
    }

    return {
      absolute: real,
      root,
      relative,
      display: `${root.alias}:${relative || "."}`,
      exists,
    };
  }

  /** Display form for any absolute real path inside a root. */
  display(absReal: string): string {
    const root = this.rootFor(absReal);
    if (!root) return "<outside-roots>";
    return `${root.alias}:${toPosix(path.relative(root.path, absReal)) || "."}`;
  }
}

// ---------------------------------------------------------------------------
// Binary / size helpers
// ---------------------------------------------------------------------------

const BINARY_SNIFF_BYTES = 8192;

export function isBinaryBuffer(buf: Uint8Array): boolean {
  const len = Math.min(buf.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < len; i++) if (buf[i] === 0) return true;
  return false;
}

/** Read the head of a file and check for NUL bytes. */
export async function isBinaryFile(absPath: string): Promise<boolean> {
  const handle = await fs.open(absPath, "r");
  try {
    const buf = Buffer.alloc(BINARY_SNIFF_BYTES);
    const { bytesRead } = await handle.read(buf, 0, BINARY_SNIFF_BYTES, 0);
    return isBinaryBuffer(buf.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

/** Ensure a path is an existing, text (non-binary) regular file. Returns its size. */
export async function assertTextFile(absPath: string, display: string): Promise<number> {
  const st = await fs.stat(absPath);
  if (st.isDirectory()) throw new SandboxError(`${display} is a directory, not a file.`);
  if (!st.isFile()) throw new SandboxError(`${display} is not a regular file.`);
  if (await isBinaryFile(absPath)) {
    throw new SandboxError(`${display} appears to be a binary file; text tools only operate on text files.`);
  }
  return st.size;
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/** Constant-time token comparison (hash first so lengths always match). */
export function safeTokenEqual(provided: string, expected: string): boolean {
  const a = crypto.createHash("sha256").update(provided, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b) && provided.length === expected.length;
}

/**
 * Verify `Authorization: Bearer <token>` (or `x-api-key: <token>` fallback)
 * against the expected token using a timing-safe comparison.
 */
export function verifyBearerAuth(req: IncomingMessage, expectedToken: string | undefined): boolean {
  if (!expectedToken) return false;
  const auth = headerValue(req, "authorization");
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match && safeTokenEqual(match[1]!.trim(), expectedToken)) return true;
  }
  const apiKey = headerValue(req, "x-api-key");
  if (apiKey && safeTokenEqual(apiKey.trim(), expectedToken)) return true;
  return false;
}
