import { spawn } from "node:child_process";

const isWin = process.platform === "win32";

export interface ExecOptions {
  cwd: string;
  timeoutMs: number;
  /** Max bytes captured per stream; the rest is discarded (process keeps running). */
  maxOutputBytes: number;
  env?: NodeJS.ProcessEnv;
}

export interface ExecResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

/** Environment passed to child processes: inherits PATH etc. but never our secrets. */
export function childEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key === "MCP_AUTH_TOKEN" || key === "MCP_PROJECTS") delete env[key];
  }
  return { ...env, GIT_TERMINAL_PROMPT: "0", NO_COLOR: "1", FORCE_COLOR: "0", ...extra };
}

class Capture {
  private chunks: Buffer[] = [];
  private size = 0;
  truncated = false;
  constructor(private readonly max: number) {}
  push(chunk: Buffer): void {
    if (this.size >= this.max) {
      this.truncated = true;
      return;
    }
    const room = this.max - this.size;
    if (chunk.length > room) {
      this.chunks.push(chunk.subarray(0, room));
      this.size = this.max;
      this.truncated = true;
    } else {
      this.chunks.push(chunk);
      this.size += chunk.length;
    }
  }
  text(): string {
    // Decoding a possibly-cut buffer: TextDecoder replaces a split trailing char safely.
    return new TextDecoder("utf-8").decode(Buffer.concat(this.chunks));
  }
}

/**
 * Spawn in a separate process group so killTree reaches every descendant. stdin is
 * closed so nothing can hang on input. With `shell`, `file` is a `/bin/sh -c` string.
 */
export function spawnTree(file: string, args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; shell?: boolean }) {
  const [bin, argv] = !opts.shell
    ? [file, args]
    : isWin
      ? ["cmd.exe", ["/d", "/s", "/c", file]]
      : ["/bin/sh", ["-c", file]];
  return spawn(bin, argv, {
    cwd: opts.cwd,
    env: opts.env ?? childEnv(),
    stdio: ["ignore", "pipe", "pipe"],
    detached: !isWin,
    windowsHide: true,
  });
}

type Child = ReturnType<typeof spawnTree>;

export function killTree(child: Child, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (!isWin) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    child.kill(signal);
  }
}

/** Stop waiting on output held open by a descendant that left the process group. */
export function closePipes(child: Child): void {
  child.stdout.destroy();
  child.stderr.destroy();
}

/** Run a process to completion and capture its output. */
export function runProcess(file: string, args: string[], opts: ExecOptions): Promise<ExecResult> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawnTree(file, args, opts);
    const out = new Capture(opts.maxOutputBytes);
    const err = new Capture(opts.maxOutputBytes);
    let timedOut = false;
    let force: NodeJS.Timeout | undefined;

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, "SIGTERM");
      force = setTimeout(() => {
        killTree(child, "SIGKILL");
        closePipes(child);
      }, 2000);
    }, opts.timeoutMs);

    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.on("error", (e) => {
      clearTimeout(timer);
      clearTimeout(force);
      reject(e);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      clearTimeout(force);
      resolve({
        exitCode: code,
        signal,
        stdout: out.text(),
        stderr: err.text(),
        stdoutTruncated: out.truncated,
        stderrTruncated: err.truncated,
        timedOut,
        durationMs: Date.now() - started,
      });
    });
  });
}
