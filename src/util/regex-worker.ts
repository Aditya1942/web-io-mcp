import { Worker } from "node:worker_threads";
import { ToolError } from "../tools/common.js";

export type BatchMatcher = { test(lines: string[]): Promise<boolean[]>; close(): void };

const REGEX_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const re = new RegExp(workerData.source, workerData.flags);
parentPort.on("message", (lines) => parentPort.postMessage(lines.map((l) => re.test(l))));
`;

/**
 * Runs a user regex in a worker thread so catastrophic backtracking (e.g. `(a+)+$`)
 * cannot block the event loop: once `timeoutMs` of wall-clock time has passed, the
 * worker is terminated and the search fails with a clear error.
 */
export function regexWorker(re: RegExp, timeoutMs: number): BatchMatcher {
  const worker = new Worker(REGEX_WORKER_SOURCE, { eval: true, workerData: { source: re.source, flags: re.flags } });
  worker.unref();
  const stopAt = Date.now() + timeoutMs;
  let failure: Error | undefined;
  let pending: { resolve: (r: boolean[]) => void; reject: (e: Error) => void } | undefined;
  const fail = (err: Error) => {
    failure ??= err;
    pending?.reject(failure);
    pending = undefined;
  };
  worker.on("message", (r: boolean[]) => {
    pending?.resolve(r);
    pending = undefined;
  });
  worker.on("error", (err: Error) => fail(new ToolError(`Regex search failed: ${err.message}`)));
  worker.on("exit", () => fail(new ToolError("Regex search worker stopped unexpectedly.")));
  const timer = setTimeout(() => {
    fail(
      new ToolError(
        `Regex search timed out after ${(timeoutMs / 1000).toFixed(1).replace(/\.0$/, "")}s; the pattern probably backtracks catastrophically. Simplify it (avoid nested quantifiers like (a+)+) or use a literal pattern.`,
      ),
    );
    void worker.terminate();
  }, Math.max(0, stopAt - Date.now()));
  timer.unref();
  return {
    test(lines) {
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => {
        pending = { resolve, reject };
        worker.postMessage(lines);
      });
    },
    close() {
      clearTimeout(timer);
      failure ??= new ToolError("closed");
      void worker.terminate();
    },
  };
}
