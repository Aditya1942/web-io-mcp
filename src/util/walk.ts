import fs from "node:fs/promises";
import path from "node:path";

/** Directories skipped by default in listings, globbing and search. */
export const DEFAULT_IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".vercel",
  ".cache",
  ".parcel-cache",
  "coverage",
  ".nyc_output",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  "target",
  ".gradle",
  ".idea",
  ".terraform",
  // Agent scratch state and trashed files (agent-state / trash_file tools).
  ".agent",
  ".agent-trash",
]);

export const DEFAULT_IGNORED_FILES = new Set([".DS_Store", "Thumbs.db"]);

export interface WalkEntry {
  /** Absolute path. */
  absolute: string;
  /** POSIX path relative to the walk base. */
  relative: string;
  depth: number;
  isDirectory: boolean;
  isSymlink: boolean;
}

export interface WalkOptions {
  /** Max directory depth (1 = direct children only). Infinity by default. */
  maxDepth?: number;
  includeIgnored?: boolean;
  /** Override the default ignored-directory set (ignored when includeIgnored is true). */
  ignoreDirs?: ReadonlySet<string>;
  /** Stop after yielding this many entries. */
  maxEntries?: number;
  /** Yield directory entries too (default true). */
  includeDirs?: boolean;
  signal?: AbortSignal;
}

/**
 * Breadth-stable, sorted, depth-first walk. Never follows symlinked directories,
 * which prevents both sandbox escapes and infinite loops.
 */
export async function* walk(base: string, opts: WalkOptions = {}): AsyncGenerator<WalkEntry> {
  const maxDepth = opts.maxDepth ?? Number.POSITIVE_INFINITY;
  const includeDirs = opts.includeDirs ?? true;
  const ignoreDirs = opts.ignoreDirs ?? DEFAULT_IGNORED_DIRS;
  let yielded = 0;

  async function* visit(dir: string, relDir: string, depth: number): AsyncGenerator<WalkEntry> {
    if (depth > maxDepth) return;
    let dirents: import("node:fs").Dirent[];
    try {
      dirents = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return; // unreadable directory: skip silently
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));

    for (const d of dirents) {
      if (opts.signal?.aborted) return;
      if (opts.maxEntries !== undefined && yielded >= opts.maxEntries) return;
      const isDir = d.isDirectory();
      if (!opts.includeIgnored) {
        if (isDir && ignoreDirs.has(d.name)) continue;
        if (!isDir && DEFAULT_IGNORED_FILES.has(d.name)) continue;
      }
      const absolute = path.join(dir, d.name);
      const relative = relDir ? `${relDir}/${d.name}` : d.name;
      const entry: WalkEntry = {
        absolute,
        relative,
        depth,
        isDirectory: isDir,
        isSymlink: d.isSymbolicLink(),
      };
      if (!isDir || includeDirs) {
        yielded++;
        yield entry;
      }
      if (isDir) yield* visit(absolute, relative, depth + 1);
    }
  }

  yield* visit(base, "", 1);
}
