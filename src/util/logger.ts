/**
 * Minimal structured logger. Always writes to stderr so the stdio transport's
 * stdout channel stays reserved for JSON-RPC frames.
 */
type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function threshold(): number {
  const lvl = (process.env.MCP_LOG_LEVEL ?? "info").toLowerCase() as Level;
  return ORDER[lvl] ?? ORDER.info;
}

function write(level: Level, msg: string, meta?: Record<string, unknown>): void {
  if (ORDER[level] < threshold()) return;
  const line = `${new Date().toISOString()} [${level.toUpperCase()}] ${msg}`;
  process.stderr.write(meta && Object.keys(meta).length ? `${line} ${JSON.stringify(meta)}\n` : `${line}\n`);
}

export const log = {
  debug: (msg: string, meta?: Record<string, unknown>) => write("debug", msg, meta),
  info: (msg: string, meta?: Record<string, unknown>) => write("info", msg, meta),
  warn: (msg: string, meta?: Record<string, unknown>) => write("warn", msg, meta),
  error: (msg: string, meta?: Record<string, unknown>) => write("error", msg, meta),
};
