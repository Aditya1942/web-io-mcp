import fs from "node:fs/promises";
import path from "node:path";
import type { ProjectRoot } from "../config.js";
import { isInside } from "../security/sandbox.js";
import { walk } from "../util/walk.js";
import { asString, parseFrontmatter } from "./frontmatter.js";

export type SkillKind = "skill" | "rule" | "instruction";

export interface SkillEntry {
  name: string;
  description: string;
  kind: SkillKind;
  /** Root alias the entry was found in. */
  root: string;
  /** POSIX path of the skill/rule/instruction file, relative to the root. */
  path: string;
  /** POSIX path of the skill directory relative to the root (skills only). */
  skillDir?: string;
  /** Number of bundled resource files in the skill directory (skills only). */
  resources: number;
  /** Absolute paths (internal use, never returned verbatim to clients). */
  absPath: string;
  absSkillDir?: string;
  /** Extra frontmatter fields worth surfacing (e.g. globs/alwaysApply for Cursor rules). */
  meta?: Record<string, string>;
}

/** Directories that hold `<skill>/SKILL.md` trees. */
const SKILL_DIRS = [".agents/skills", ".claude/skills", "skills"];
const CURSOR_RULES_DIR = ".cursor/rules";
const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md", ".cursorrules", ".github/copilot-instructions.md"];

const SKILL_SCAN_DEPTH = 6;
/** Inside skill trees only skip true noise; names like build/ or dist/ may be real skills. */
const SKILL_IGNORE_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git", "__pycache__", ".venv", "venv"]);
const MAX_RESOURCES_LISTED = 500;
const MAX_METADATA_READ_BYTES = 64 * 1024;

async function isDir(p: string): Promise<boolean> {
  return fs
    .stat(p)
    .then((s) => s.isDirectory())
    .catch(() => false);
}

async function isFile(p: string): Promise<boolean> {
  return fs
    .stat(p)
    .then((s) => s.isFile())
    .catch(() => false);
}

/** Read just enough of a file to parse frontmatter and a fallback description. */
async function readHead(absPath: string): Promise<string> {
  const handle = await fs.open(absPath, "r");
  try {
    const buf = Buffer.alloc(MAX_METADATA_READ_BYTES);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

/** First meaningful prose line of a markdown body, used when no description is given. */
function firstParagraph(body: string): string {
  let inFence = false;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line || line.startsWith("#") || line.startsWith("<!--") || /^[-*_]{3,}$/.test(line)) continue;
    return line.replace(/^[-*>]\s+/, "").slice(0, 240);
  }
  return "";
}

function headingTitle(body: string): string | undefined {
  const m = /^#\s+(.+)$/m.exec(body);
  return m?.[1]?.trim();
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

/** Recursively list resource files in a skill directory (excluding SKILL.md itself). */
export async function listSkillResources(absSkillDir: string, limit = MAX_RESOURCES_LISTED): Promise<string[]> {
  const out: string[] = [];
  for await (const entry of walk(absSkillDir, { includeDirs: false, maxEntries: limit + 1, ignoreDirs: SKILL_IGNORE_DIRS })) {
    if (entry.relative === "SKILL.md") continue;
    if (entry.isSymlink) {
      // Only list symlinks that stay inside the skill directory.
      const real = await fs.realpath(entry.absolute).catch(() => undefined);
      if (!real || !isInside(real, absSkillDir, false)) continue;
    }
    out.push(entry.relative);
    if (out.length >= limit) break;
  }
  return out;
}

async function loadSkill(root: ProjectRoot, skillFile: string): Promise<SkillEntry | undefined> {
  let head: string;
  try {
    head = await readHead(skillFile);
  } catch {
    return undefined;
  }
  const { data, body } = parseFrontmatter(head);
  const absSkillDir = path.dirname(skillFile);
  const resources = await listSkillResources(absSkillDir);
  return {
    name: asString(data.name) ?? path.basename(absSkillDir),
    description: asString(data.description) ?? firstParagraph(body),
    kind: "skill",
    root: root.alias,
    path: toPosix(path.relative(root.path, skillFile)),
    skillDir: toPosix(path.relative(root.path, absSkillDir)),
    resources: resources.length,
    absPath: skillFile,
    absSkillDir,
  };
}

async function loadRule(root: ProjectRoot, file: string, kind: SkillKind, fallbackName: string): Promise<SkillEntry | undefined> {
  let head: string;
  try {
    head = await readHead(file);
  } catch {
    return undefined;
  }
  const { data, body } = parseFrontmatter(head);
  const meta: Record<string, string> = {};
  for (const key of ["globs", "alwaysApply"]) {
    const v = asString(data[key]);
    if (v !== undefined) meta[key] = v;
  }
  return {
    name: asString(data.name) ?? (kind === "instruction" ? fallbackName : fallbackName.replace(/\.(md|mdc)$/i, "")),
    description: asString(data.description) ?? headingTitle(body) ?? firstParagraph(body),
    kind,
    root: root.alias,
    path: toPosix(path.relative(root.path, file)),
    resources: 0,
    absPath: file,
    ...(Object.keys(meta).length ? { meta } : {}),
  };
}

/**
 * Discover skills, Cursor rules and instruction files in one root. Symlinks that
 * point outside the root are ignored; nothing outside the root is ever read.
 */
export async function discoverSkills(root: ProjectRoot): Promise<SkillEntry[]> {
  const entries: SkillEntry[] = [];
  const seen = new Set<string>();

  const add = (e: SkillEntry | undefined) => {
    if (e && !seen.has(e.absPath)) {
      seen.add(e.absPath);
      entries.push(e);
    }
  };

  const safeReal = async (p: string): Promise<string | undefined> => {
    const real = await fs.realpath(p).catch(() => undefined);
    return real && isInside(real, root.path, true) ? real : undefined;
  };

  // 1) SKILL.md trees
  for (const rel of SKILL_DIRS) {
    const dir = await safeReal(path.join(root.path, rel));
    if (!dir || !(await isDir(dir))) continue;
    if (await isFile(path.join(dir, "SKILL.md"))) add(await loadSkill(root, path.join(dir, "SKILL.md")));
    for await (const entry of walk(dir, { maxDepth: SKILL_SCAN_DEPTH, includeDirs: false, ignoreDirs: SKILL_IGNORE_DIRS })) {
      if (entry.isSymlink) {
        // Symlinked skill directories (e.g. .claude/skills/x -> ../../.agents/skills/x)
        // are followed only when they resolve inside the same root.
        const real = await safeReal(entry.absolute);
        if (real && (await isDir(real))) {
          const skillFile = path.join(real, "SKILL.md");
          if (await isFile(skillFile)) add(await loadSkill(root, skillFile));
          continue;
        }
      }
      if (entry.relative.split("/").pop() !== "SKILL.md") continue;
      const real = await safeReal(entry.absolute);
      if (real) add(await loadSkill(root, real));
    }
  }

  // 2) Cursor rules
  const rulesDir = await safeReal(path.join(root.path, CURSOR_RULES_DIR));
  if (rulesDir && (await isDir(rulesDir))) {
    for await (const entry of walk(rulesDir, { maxDepth: SKILL_SCAN_DEPTH, includeDirs: false, ignoreDirs: SKILL_IGNORE_DIRS })) {
      if (!/\.(md|mdc)$/i.test(entry.relative)) continue;
      const real = await safeReal(entry.absolute);
      if (real) add(await loadRule(root, real, "rule", path.basename(entry.relative)));
    }
  }

  // 3) Project instruction files
  for (const rel of INSTRUCTION_FILES) {
    const real = await safeReal(path.join(root.path, rel));
    if (real && (await isFile(real))) add(await loadRule(root, real, "instruction", rel));
  }

  const kindOrder: Record<SkillKind, number> = { instruction: 0, skill: 1, rule: 2 };
  entries.sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind] || a.path.localeCompare(b.path));
  return entries;
}

export async function discoverAll(roots: ProjectRoot[]): Promise<SkillEntry[]> {
  const all = await Promise.all(roots.map((r) => discoverSkills(r)));
  return all.flat();
}

/** Client-safe view of an entry (no absolute paths). */
export function publicEntry(e: SkillEntry) {
  return {
    name: e.name,
    description: e.description,
    kind: e.kind,
    root: e.root,
    path: e.path,
    ...(e.skillDir !== undefined ? { skillDir: e.skillDir } : {}),
    resources: e.resources,
    ...(e.meta ? { meta: e.meta } : {}),
  };
}
