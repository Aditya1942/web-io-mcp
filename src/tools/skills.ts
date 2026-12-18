import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { ProjectRoot } from "../config.js";
import { assertTextFile, isInside } from "../security/sandbox.js";
import { discoverAll, discoverSkills, listSkillResources, publicEntry, type SkillEntry } from "../skills/loader.js";
import { READ_ONLY_ANNOTATIONS, ToolError, jsonResult, safeHandler, textResult, type ToolContext } from "./common.js";

export function registerSkillTools(ctx: ToolContext): void {
  const { server, config, sandbox } = ctx;

  function rootsFor(rootRef?: string): ProjectRoot[] {
    return rootRef ? [sandbox.getRoot(rootRef)] : sandbox.roots;
  }

  /** Locate one skill/rule/instruction by name or path, with helpful ambiguity errors. */
  async function findEntry(args: { name?: string; path?: string; root?: string }): Promise<SkillEntry> {
    if (!args.name && !args.path) throw new ToolError("Provide either `name` or `path`.");

    if (args.path) {
      const target = await sandbox.resolveSafePath(args.path, { mustExist: true, allowRoot: false, root: args.root });
      const entries = await discoverSkills(target.root);
      const isDirTarget = (await fs.stat(target.absolute)).isDirectory();
      const match = entries.find((e) =>
        isDirTarget ? e.absSkillDir === target.absolute : e.absPath === target.absolute,
      );
      if (!match) {
        throw new ToolError(
          `${target.display} is not a discovered skill, rule or instruction file. Use list_project_skills to see available entries.`,
        );
      }
      return match;
    }

    const wanted = args.name!.trim();
    const entries = await discoverAll(rootsFor(args.root));
    let matches = entries.filter((e) => e.name === wanted);
    if (matches.length === 0) matches = entries.filter((e) => e.name.toLowerCase() === wanted.toLowerCase());
    if (matches.length === 0) {
      // Allow referring to a skill by its directory name.
      matches = entries.filter((e) => e.skillDir && path.posix.basename(e.skillDir) === wanted);
    }
    if (matches.length === 0) {
      const names = [...new Set(entries.map((e) => e.name))].slice(0, 40);
      throw new ToolError(
        `No skill or instruction named "${wanted}".${names.length ? ` Available: ${names.join(", ")}` : " No skills were discovered."}`,
      );
    }
    if (matches.length > 1) {
      // Prefer real skills over rules/instructions with the same name.
      const skills = matches.filter((m) => m.kind === "skill");
      if (skills.length === 1) return skills[0]!;
      throw new ToolError(
        `"${wanted}" is ambiguous: ${matches.map((m) => `${m.root}:${m.path}`).join(", ")}. Pass \`root\` or \`path\`.`,
      );
    }
    return matches[0]!;
  }

  async function readText(absPath: string, display: string): Promise<string> {
    const size = await assertTextFile(absPath, display);
    if (size > config.maxFileBytes) {
      throw new ToolError(`${display} is ${size} bytes, above the ${config.maxFileBytes}-byte limit.`);
    }
    return fs.readFile(absPath, "utf8");
  }

  const selector = {
    name: z.string().optional().describe("Skill/rule/instruction name as shown by list_project_skills."),
    path: z
      .string()
      .optional()
      .describe("Path to the SKILL.md / rule / instruction file, or to a skill directory (absolute, `alias:rel`, or relative)."),
    root: z.string().optional().describe("Project root alias to search in (defaults to all roots)."),
  };

  server.registerTool(
    "list_project_skills",
    {
      title: "List project skills & instructions",
      description:
        "Discover project-local agent skills (.agents/skills, .claude/skills, skills/**/SKILL.md), Cursor rules (.cursor/rules/*.md|mdc) and instruction files (AGENTS.md, CLAUDE.md, GEMINI.md, .cursorrules). Returns name, description, kind, path, skillDir and resource count. Read relevant ones before working in a project.",
      inputSchema: {
        root: z.string().optional().describe("Project root alias (defaults to all roots)."),
        kind: z.enum(["skill", "rule", "instruction"]).optional().describe("Filter by kind."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("list_project_skills", async ({ root, kind }) => {
      let entries = await discoverAll(rootsFor(root));
      if (kind) entries = entries.filter((e) => e.kind === kind);
      // Never advertise files the sandbox would refuse to read.
      entries = entries.filter((e) => !sandbox.isDenied(e.path));
      return jsonResult({ count: entries.length, entries: entries.map(publicEntry) });
    }),
  );

  server.registerTool(
    "read_project_skill",
    {
      title: "Read project skill",
      description:
        "Read the full content of a skill's SKILL.md (or a rule/instruction file) by `name` or `path`, plus the list of bundled resource files (references/, scripts/, assets/, ...) in the skill's directory. Use read_skill_resource to open a resource.",
      inputSchema: selector,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("read_project_skill", async (args) => {
      const entry = await findEntry(args);
      const display = `${entry.root}:${entry.path}`;
      if (sandbox.isDenied(entry.path)) throw new ToolError(`Access denied: ${display} matches a sensitive-file pattern.`);
      const content = await readText(entry.absPath, display);
      const resources = entry.absSkillDir ? await listSkillResources(entry.absSkillDir) : [];

      const header = [
        `# ${entry.kind}: ${entry.name}`,
        `path: ${display}`,
        entry.skillDir !== undefined ? `skillDir: ${entry.root}:${entry.skillDir}` : undefined,
        entry.description ? `description: ${entry.description}` : undefined,
        entry.kind === "skill"
          ? resources.length
            ? `resources (${resources.length}):\n${resources.map((r) => `  - ${r}`).join("\n")}`
            : "resources: none"
          : undefined,
      ]
        .filter(Boolean)
        .join("\n");

      return textResult(`${header}\n\n---\n\n${content}`);
    }),
  );

  server.registerTool(
    "read_skill_resource",
    {
      title: "Read skill resource",
      description:
        "Read a bundled resource file inside a skill's directory (e.g. `references/api.md`, `scripts/build.sh`). Access is restricted to that skill's directory.",
      inputSchema: {
        ...selector,
        resource: z.string().min(1).describe("Resource path relative to the skill directory, e.g. `references/guide.md`."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    safeHandler("read_skill_resource", async ({ resource, ...sel }) => {
      const entry = await findEntry(sel);
      if (entry.kind !== "skill" || !entry.absSkillDir) {
        throw new ToolError(`"${entry.name}" is a ${entry.kind}, which has no bundled resources.`);
      }
      if (path.isAbsolute(resource) || resource.includes("\0")) {
        throw new ToolError("`resource` must be a path relative to the skill directory.");
      }

      const lexical = path.resolve(entry.absSkillDir, resource);
      if (!isInside(lexical, entry.absSkillDir, false)) {
        throw new ToolError("Access denied: resource path escapes the skill directory.");
      }
      // Global sandbox checks (realpath, roots, sensitive-file patterns) ...
      const target = await sandbox.resolveSafePath(lexical, { mustExist: true });
      // ... plus a strict realpath check against the skill directory itself.
      if (!isInside(target.absolute, entry.absSkillDir, false)) {
        throw new ToolError("Access denied: resource resolves (via symlink) outside the skill directory.");
      }
      const content = await readText(target.absolute, target.display);
      return textResult(`# ${entry.name} / ${resource}\n\n${content}`);
    }),
  );
}
