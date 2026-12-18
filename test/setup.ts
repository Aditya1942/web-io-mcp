import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";
import { configureJobLogs } from "../src/util/jobs.js";

// Keep each test file's job logs in its own temp folder instead of the shared one.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-coding-mcp-test-logs-"));
configureJobLogs({ dir });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
