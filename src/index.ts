#!/usr/bin/env node
import type { Server as HttpServer } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ConfigError, USAGE, loadConfig } from "./config.js";
import { startHttpServer } from "./transports/http.js";
import { startStdioServer } from "./transports/stdio.js";
import { UpstreamManager } from "./upstream/manager.js";
import { BrowserManager, openLoginBrowser } from "./browser/manager.js";
import { stopAllJobs } from "./util/jobs.js";
import { log } from "./util/logger.js";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stderr.write(USAGE);
    return;
  }

  let config;
  try {
    config = loadConfig(argv);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`Configuration error: ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }

  if (argv.includes("--browser-login")) {
    process.stderr.write(
      `Opening Chrome with the browser profile (${config.browserProfileDir}).\nSign in, then quit Chrome (Cmd+Q / close all windows) to save. Stop web-io-mcp first: only one browser can use the profile.\n`,
    );
    await openLoginBrowser({ profileDir: config.browserProfileDir, chromePath: config.browserChromePath, url: "https://gemini.google.com/app" });
    process.stderr.write("Chrome closed; the login is saved in the profile.\n");
    return;
  }

  let httpServer: HttpServer | undefined;
  let mcpServer: McpServer | undefined;

  // Project MCP servers start once, before any client connects, so their tools are listed from the first request.
  const upstreams = config.upstreams.length ? new UpstreamManager(config) : undefined;
  await upstreams?.start();

  // Browser tools are listed from the first request too; Chromium itself starts on the first browser call.
  // A failure here (e.g. a broken install) disables the browser tools but never stops the server.
  let browser: BrowserManager | undefined;
  if (config.enableBrowser) {
    const candidate = new BrowserManager(config);
    try {
      await candidate.start();
      browser = candidate;
    } catch (err) {
      log.warn(`browser tools disabled: ${(err as Error).message}`);
      await candidate.close().catch(() => {});
    }
  }

  if (config.transport === "stdio") {
    mcpServer = await startStdioServer(config, upstreams, browser);
    // Exit when the client closes our stdin.
    process.stdin.on("end", () => void shutdown("stdin closed"));
  } else {
    httpServer = await startHttpServer(config, upstreams, browser);
  }

  let shuttingDown = false;
  async function shutdown(reason: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`Shutting down (${reason})`);
    const force = setTimeout(() => process.exit(0), 5000);
    force.unref();
    try {
      await stopAllJobs();
      await upstreams?.close();
      await browser?.close();
      await mcpServer?.close();
      if (httpServer) {
        await new Promise<void>((resolve) => {
          httpServer!.close(() => resolve());
          httpServer!.closeIdleConnections?.();
        });
      }
    } finally {
      process.exit(0);
    }
  }

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

process.on("unhandledRejection", (reason) => {
  log.error("Unhandled promise rejection", { error: (reason as Error)?.stack ?? String(reason) });
});

main().catch((err) => {
  const e = err as NodeJS.ErrnoException;
  if (e?.code === "EADDRINUSE") {
    process.stderr.write(`Port already in use: ${e.message}\n`);
  } else {
    process.stderr.write(`Fatal: ${e?.stack ?? String(err)}\n`);
  }
  process.exit(1);
});
