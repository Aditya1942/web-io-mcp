import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { closePipes, killTree, spawnTree } from "./exec.js";
import { log } from "./logger.js";

export type JobStatus = "running" | "exited" | "timed_out" | "stopped";
type Stream = "stdout" | "stderr";

/** Characters of output kept per job. Older output is dropped first. */
const MAX_LOG_CHARS = 8 * 1024 * 1024;
const CHUNK_CHARS = 64 * 1024;
const MAX_RUNNING = 20;
const MAX_FINISHED = 20;
const KILL_GRACE_MS = 2000;

// ---------------------------------------------------------------------------
// Persisted job logs
//
// Every job's full output is also written to
// `<tmpdir>/local-coding-mcp-jobs/<pid>-<startTime>/<jobId>.log` (directories 0700,
// file 0600, created with O_EXCL): stdout and stderr interleaved in arrival order,
// UTF-8, exactly what job_output shows, with no stream markers. Each server process
// has its own subdirectory, so one process never deletes another's live logs. A log
// is capped at MAX_LOG_FILE_BYTES; past that one marker line is written and the rest
// is dropped. A finished job's log is deleted `ttlMs` after the job ENDS (default 1h,
// MCP_JOB_LOG_TTL_MS). Sweeps (when the first job starts, then at most every
// SWEEP_EVERY_MS) remove expired logs in this process's directory and whole
// directories of dead processes that are older than the TTL.
// ---------------------------------------------------------------------------

const LOG_DIR_NAME = "local-coding-mcp-jobs";
export const MAX_LOG_FILE_BYTES = 64 * 1024 * 1024;
/** Pause the job's output pipes while this much log data is waiting to be flushed. */
const LOG_HIGH_WATER_BYTES = 4 * 1024 * 1024;
const DEFAULT_LOG_TTL_MS = 60 * 60 * 1000;
const SWEEP_EVERY_MS = 10 * 60 * 1000;
const JOB_ID = /^job_[0-9a-f]{8}$/;
const PROCESS_DIR = /^(\d+)-(\d+)$/;
const PROCESS_DIR_NAME = `${process.pid}-${Math.round(performance.timeOrigin)}`;

const logSettings: { dir: string | undefined; ttlMs: number } = { dir: undefined, ttlMs: DEFAULT_LOG_TTL_MS };
let resolvedBaseDir: string | undefined;
let resolvedLogDir: string | undefined;
let lastSweep = 0;

/** Set where logs go and how long finished ones are kept. Safe to call repeatedly. */
export function configureJobLogs(opts: { dir?: string; ttlMs?: number }): void {
  if (opts.ttlMs !== undefined && opts.ttlMs > 0) logSettings.ttlMs = opts.ttlMs;
  if (opts.dir !== undefined && opts.dir !== logSettings.dir) {
    logSettings.dir = opts.dir;
    resolvedBaseDir = undefined;
    resolvedLogDir = undefined;
    lastSweep = 0;
  }
}

/** mkdir 0700 and make sure it is a real directory owned by us (a shared tmpdir could hold a planted one). */
function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  const uid = process.getuid?.();
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) throw new Error("not a private directory");
  if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

/** The shared parent directory holding one subdirectory per server process. */
function jobLogBaseDir(): string {
  if (resolvedBaseDir) return resolvedBaseDir;
  const wanted = logSettings.dir ?? path.join(os.tmpdir(), LOG_DIR_NAME);
  try {
    ensurePrivateDir(wanted);
    resolvedBaseDir = wanted;
  } catch (err) {
    log.warn("job log directory unusable; using a private temp directory", { error: (err as Error).message });
    resolvedBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), `${LOG_DIR_NAME}-`));
  }
  return resolvedBaseDir;
}

/** This process's log directory (`<base>/<pid>-<startTime>`), created 0700 on first use. */
export function jobLogDir(): string {
  if (resolvedLogDir) return resolvedLogDir;
  const dir = path.join(jobLogBaseDir(), PROCESS_DIR_NAME);
  try {
    ensurePrivateDir(dir);
    resolvedLogDir = dir;
  } catch (err) {
    log.warn("job log directory unusable; using a private temp directory", { error: (err as Error).message });
    resolvedLogDir = fs.mkdtempSync(path.join(os.tmpdir(), `${LOG_DIR_NAME}-`));
  }
  return resolvedLogDir;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Delete expired logs: finished jobs' logs in this process's directory once the TTL
 * has passed since the job ended (file mtime for jobs no longer in the registry),
 * and directories of dead server processes untouched for longer than the TTL.
 * Returns the number of files and directories removed.
 */
export async function sweepJobLogs(now = Date.now()): Promise<number> {
  lastSweep = now;
  const ttl = logSettings.ttlMs;
  const own = jobLogDir();
  const jobs = new Map([...registry.values()].map((j) => [`${j.id}.log`, j]));
  let removed = 0;

  for (const name of await fs.promises.readdir(own).catch(() => [] as string[])) {
    if (!/^job_[0-9a-f]{8}\.log$/.test(name)) continue;
    const job = jobs.get(name);
    if (job?.running) continue;
    const file = path.join(own, name);
    try {
      const endedAt = job?.endedAt ?? (await fs.promises.lstat(file)).mtimeMs;
      if (endedAt + ttl <= now) {
        await fs.promises.unlink(file);
        if (job) job.logExpired = true;
        removed++;
      }
    } catch {
      /* raced with another delete */
    }
  }

  const base = jobLogBaseDir();
  for (const name of await fs.promises.readdir(base).catch(() => [] as string[])) {
    const m = PROCESS_DIR.exec(name);
    if (!m || name === PROCESS_DIR_NAME || pidAlive(Number(m[1]))) continue;
    const dir = path.join(base, name);
    try {
      const st = await fs.promises.lstat(dir);
      if (!st.isDirectory() || st.mtimeMs + ttl > now) continue;
      // A dead process's files may still be young (it died right after a job): check them too.
      const entries = await fs.promises.readdir(dir);
      let newest = st.mtimeMs;
      for (const e of entries) newest = Math.max(newest, (await fs.promises.lstat(path.join(dir, e))).mtimeMs);
      if (newest + ttl > now) continue;
      await fs.promises.rm(dir, { recursive: true, force: true });
      removed++;
    } catch {
      /* raced with another sweep */
    }
  }
  return removed;
}

export interface JobSpec {
  file: string;
  args: string[];
  shell: boolean;
  cwd: string;
  /** Shown to the client instead of the absolute cwd. */
  cwdDisplay: string;
  command: string;
  timeoutMs: number;
  /** Keep the saved log this long after the job ends (default: configureJobLogs ttlMs). */
  logTtlMs?: number;
}

export interface LogSlice {
  text: string;
  /** Where `text` really starts; later than requested if older output was dropped. */
  offset: number;
  nextOffset: number;
  /** More output is already available at `nextOffset`. */
  hasMore: boolean;
}

export class Job {
  readonly id = `job_${crypto.randomBytes(4).toString("hex")}`;
  readonly startedAt = Date.now();
  readonly done: Promise<void>;
  status: JobStatus = "running";
  exitCode: number | null = null;
  signal: NodeJS.Signals | null = null;
  endedAt: number | undefined;

  /** Absolute path of the saved output log (server-local; never shown to clients). */
  readonly logPath: string;
  /** Bytes written to the saved log so far. */
  logBytes = 0;
  /** The saved log was deleted after its TTL. */
  logExpired = false;
  /** Writing the saved log failed; job output is still kept in memory. */
  logError: string | undefined;

  private chunks: Array<{ stream: Stream; start: number; text: string }> = [];
  private end = 0;
  private endReason: JobStatus = "exited";
  private killing = false;
  private logStream: fs.WriteStream | undefined;
  private logCapped = false;

  constructor(
    readonly spec: JobSpec,
    private readonly child: ReturnType<typeof spawnTree>,
  ) {
    this.logPath = path.join(jobLogDir(), `${this.id}.log`);
    try {
      // O_EXCL: never follow or reuse a file someone else placed at this name.
      this.logStream = fs.createWriteStream(this.logPath, { flags: "wx", mode: 0o600 });
      this.logStream.on("error", (err) => {
        this.logError = err.message;
        this.resumePipes();
        log.warn(`job ${this.id}: cannot write output log`, { error: err.message });
      });
      this.logStream.on("drain", () => this.resumePipes());
    } catch (err) {
      this.logError = (err as Error).message;
    }

    const timer = setTimeout(() => this.kill("timed_out"), spec.timeoutMs);
    this.timeoutTimer = timer;
    for (const stream of ["stdout", "stderr"] as const) {
      const decoder = new StringDecoder("utf8");
      child[stream].on("data", (c: Buffer) => this.append(stream, decoder.write(c)));
      child[stream].on("end", () => this.append(stream, decoder.end()));
    }
    // "close" waits for the pipes, so `server &` stays a running, stoppable job.
    this.done = new Promise((resolve) => {
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        this.exitCode = code;
        this.signal = signal;
        this.endedAt = Date.now();
        // The job counts as finished only once its log is flushed, so a search right after sees everything.
        void this.closeLog().then(() => {
          this.status = this.endReason;
          this.scheduleLogExpiry(spec.logTtlMs ?? logSettings.ttlMs);
          resolve();
        });
      });
    });
  }

  private closeLog(): Promise<void> {
    const stream = this.logStream;
    this.resumePipes();
    if (!stream || stream.destroyed) return Promise.resolve();
    return new Promise((resolve) => {
      const fallback = setTimeout(resolve, 2000);
      stream.once("close", () => {
        clearTimeout(fallback);
        resolve();
      });
      stream.end();
    });
  }

  /** Remove the log of a job whose process never started. */
  discardLog(): void {
    clearTimeout(this.timeoutTimer);
    this.status = "exited";
    this.endedAt ??= Date.now();
    this.logExpired = true;
    const unlink = () => void fs.promises.unlink(this.logPath).catch(() => {});
    const stream = this.logStream;
    // The file is opened asynchronously: delete it only once the stream has closed.
    if (stream && !stream.closed) {
      stream.once("close", unlink);
      stream.destroy();
    } else unlink();
  }

  private pipesPaused = false;
  private timeoutTimer: NodeJS.Timeout | undefined;
  private resumePipes(): void {
    if (!this.pipesPaused) return;
    this.pipesPaused = false;
    this.child.stdout.resume();
    this.child.stderr.resume();
  }

  private scheduleLogExpiry(ttlMs: number): void {
    const timer = setTimeout(() => {
      this.logExpired = true;
      fs.promises.unlink(this.logPath).catch(() => {});
    }, ttlMs);
    timer.unref();
  }

  get running(): boolean {
    return this.status === "running";
  }

  get durationMs(): number {
    return (this.endedAt ?? Date.now()) - this.startedAt;
  }

  private append(stream: Stream, text: string): void {
    if (!text) return;
    this.writeLog(text);
    const last = this.chunks.at(-1);
    if (last && last.stream === stream && last.text.length < CHUNK_CHARS) last.text += text;
    else this.chunks.push({ stream, start: this.end, text });
    this.end += text.length;
    while (this.chunks.length > 1 && this.end - this.chunks[0]!.start > MAX_LOG_CHARS) this.chunks.shift();
  }

  private writeLog(text: string): void {
    const stream = this.logStream;
    if (!stream || stream.destroyed || this.logCapped) return;
    const bytes = Buffer.byteLength(text, "utf8");
    if (this.logBytes + bytes > MAX_LOG_FILE_BYTES) {
      this.logCapped = true;
      const marker = `\n[local-coding-mcp] log capped at ${MAX_LOG_FILE_BYTES} bytes; later output is not saved.\n`;
      stream.write(marker);
      this.logBytes += Buffer.byteLength(marker);
      return;
    }
    // Backpressure: a process writing faster than the disk takes is paused, not buffered without bound.
    if (!stream.write(text) && stream.writableLength >= LOG_HIGH_WATER_BYTES && !this.pipesPaused) {
      this.pipesPaused = true;
      this.child.stdout.pause();
      this.child.stderr.pause();
    }
    this.logBytes += bytes;
  }

  /** Output of one stream, in order. */
  streamText(stream: Stream): string {
    return this.chunks
      .filter((c) => c.stream === stream)
      .map((c) => c.text)
      .join("");
  }

  /** Combined output from `offset`, or the latest `maxChars` when it is omitted. */
  read(offset: number | undefined, maxChars: number): LogSlice {
    const oldest = this.chunks[0]?.start ?? 0;
    const from = Math.min(this.end, Math.max(oldest, offset ?? this.end - maxChars));
    const to = Math.min(this.end, from + maxChars);
    const text = this.chunks
      .filter((c) => c.start < to && c.start + c.text.length > from)
      .map((c) => c.text.slice(Math.max(0, from - c.start), to - c.start))
      .join("");
    return { text, offset: from, nextOffset: to, hasMore: to < this.end };
  }

  /**
   * Like read, but `maxBytes` counts UTF-8 bytes. Offsets stay character offsets.
   * Without `offset` the latest output is returned.
   */
  readBytes(offset: number | undefined, maxBytes: number): LogSlice {
    // A character is at least one byte, so maxBytes characters always cover the budget.
    const slice = this.read(offset, maxBytes);
    if (Buffer.byteLength(slice.text, "utf8") <= maxBytes) return slice;
    const buf = Buffer.from(slice.text, "utf8");
    if (offset === undefined) {
      let start = buf.length - maxBytes;
      while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
      const text = buf.subarray(start).toString("utf8");
      return { text, offset: slice.nextOffset - text.length, nextOffset: slice.nextOffset, hasMore: slice.hasMore };
    }
    let end = maxBytes;
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
    const text = buf.subarray(0, end).toString("utf8");
    return { text, offset: slice.offset, nextOffset: slice.offset + text.length, hasMore: true };
  }

  /** Resolve when the job ends or `ms` passes, whichever is first. */
  async wait(ms: number): Promise<void> {
    if (!this.running || ms <= 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.done, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
  }

  /**
   * SIGTERM the process group, then SIGKILL whatever is left after a grace period.
   * The SIGKILL is sent even if the leader exits first: a descendant that ignores
   * SIGTERM and no longer holds our pipes would otherwise survive.
   */
  kill(reason: "timed_out" | "stopped"): void {
    if (!this.running || this.killing) return;
    this.killing = true;
    this.endReason = reason;
    if (this.groupMayLive()) killTree(this.child, "SIGTERM");
    setTimeout(() => this.forceKill(), KILL_GRACE_MS).unref();
  }

  /** SIGKILL every process left in the job's group and stop waiting on its pipes. */
  forceKill(): void {
    // A leader that exited on its own with an empty group leaves a pgid the OS may reuse: never signal it.
    if (this.groupMayLive()) killTree(this.child, "SIGKILL");
    closePipes(this.child);
  }

  /** False once the leader exited and no process of its group is left. */
  private groupMayLive(): boolean {
    const exited = this.child.exitCode !== null || this.child.signalCode !== null;
    return !exited || groupAlive(this.child.pid);
  }

  get wasKilled(): boolean {
    return this.killing;
  }
}

/** True while any process of the group led by `pid` is alive (always true on Windows: no groups there). */
function groupAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  if (process.platform === "win32") return true;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Commands outlive the HTTP request that started them, so jobs live per process. */
const registry = new Map<string, Job>();

export async function startJob(spec: JobSpec): Promise<Job> {
  const running = [...registry.values()].filter((j) => j.running);
  if (running.length >= MAX_RUNNING) {
    throw new Error(`Too many running jobs (${MAX_RUNNING}). Stop one with stop_job first.`);
  }
  if (Date.now() - lastSweep > SWEEP_EVERY_MS) void sweepJobLogs().catch(() => {});
  const child = spawnTree(spec.file, spec.args, { cwd: spec.cwd, shell: spec.shell });
  // Listeners attach and the job is registered before the first await, so no output or
  // exit event is missed and list_jobs finds it even if the caller goes away meanwhile.
  const job = new Job(spec, child);
  registry.set(job.id, job);
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.on("error", reject);
    });
  } catch (err) {
    registry.delete(job.id);
    job.discardLog();
    throw err;
  }

  const finished = [...registry.values()].filter((j) => !j.running);
  for (const old of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED))) registry.delete(old.id);
  return job;
}

export function getJob(id: string): Job | undefined {
  return registry.get(id);
}

/**
 * The saved log of a job, by id: from the registry, or (after the job was evicted
 * from it) straight from the log directory while the file is still within its TTL.
 */
export function findJobLog(id: string): { path: string; job: Job | undefined; expired: boolean } | undefined {
  const job = registry.get(id);
  if (job) return { path: job.logPath, job, expired: job.logExpired || (!job.running && !fs.existsSync(job.logPath)) };
  if (!JOB_ID.test(id)) return undefined;
  const file = path.join(jobLogDir(), `${id}.log`);
  return fs.existsSync(file) ? { path: file, job: undefined, expired: false } : undefined;
}

export function listJobs(): Job[] {
  return [...registry.values()].reverse();
}

/** Stop every running job; used at shutdown because jobs run in their own process groups. */
export async function stopAllJobs(): Promise<void> {
  const running = [...registry.values()].filter((j) => j.running);
  for (const job of running) job.kill("stopped");
  await Promise.all(running.map((j) => j.wait(KILL_GRACE_MS + 1000)));
  // The grace timers are unref'd and may not fire before exit: finish off every killed group now.
  const recent = Date.now() - 10_000;
  for (const job of registry.values()) if (job.wasKilled && (job.endedAt ?? Date.now()) >= recent) job.forceKill();
}
