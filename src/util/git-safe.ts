import { realpath } from "node:fs/promises";
import path from "node:path";

/**
 * Config overrides prepended to EVERY git invocation the server makes (before the
 * subcommand), so a client that can write files cannot turn git into code execution.
 *
 * Attack this blocks: write_file creates `evil/HEAD`, `evil/objects/`, `evil/refs/`
 * and `evil/config`; git then discovers `evil/` as a bare repository and honours its
 * config (`core.fsmonitor`, `core.worktree`, `gpg.program`, ...). With
 * `safe.bareRepository=explicit` git only uses a bare repo when told to via
 * --git-dir / GIT_DIR, which this server never does.
 *
 * The diff prefix overrides keep `diff --git a/x b/x` headers stable so output
 * filtering (e.g. dropping sections for denied files) cannot be bypassed by a
 * user-level `diff.noprefix` / `diff.mnemonicPrefix` setting.
 */
export const SAFE_GIT_ARGS: readonly string[] = [
  "-c",
  "safe.bareRepository=explicit",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "diff.noprefix=false",
  "-c",
  "diff.mnemonicPrefix=false",
  "-c",
  "color.ui=false",
];

/** argv for `git` with the hardening config applied: `["-c", ..., ...args]`. */
export function safeGitArgs(args: readonly string[]): string[] {
  return [...SAFE_GIT_ARGS, ...args];
}

/**
 * Why a repository must not be used, or null when it is trusted.
 *
 * `safe.bareRepository` covers bare repos only. A client can still write
 * `evil/.Git` (opened as `.git` on case-insensitive filesystems) containing
 * `gitdir: ../evilrepo`, whose config sets clean filters or textconv commands that
 * git_commit or git_blame would run. Writes inside any `.git` segment are refused
 * case-insensitively, so a git directory named exactly `.git`, or one inside a
 * `.git` directory (submodules, linked worktrees), was not written by a client.
 *
 * A repository whose top level is an allowed root, or above one, is the user's own
 * setup and is trusted as is.
 */
export async function untrustedRepoReason(top: string, gitDir: string, roots: readonly string[]): Promise<string | null> {
  const strictlyInside = (child: string, parent: string) => {
    const rel = path.relative(parent, child);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  };
  const realTop = await realpath(top).catch(() => top);
  if (!roots.some((r) => strictlyInside(realTop, r))) return null;
  const realGitDir = await realpath(gitDir).catch(() => "");
  if (realGitDir.split(path.sep).includes(".git")) return null;
  return "This folder's git repository is not a regular .git directory, so a client may have written it; refusing to run git in it.";
}
