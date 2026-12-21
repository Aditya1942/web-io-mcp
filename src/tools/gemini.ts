import { z } from "zod";
import type { BrowserManager } from "../browser/manager.js";
import {
  DEFAULT_TIMEOUT_MS,
  GeminiSpawner,
  MAX_SPAWNED_CHATS,
  MAX_TIMEOUT_MS,
  PlaywrightGeminiTab,
  SpawnError,
  type ChatResult,
  type GeminiTab,
  type SpawnHost,
} from "../browser/gemini.js";
import { ToolError, safeHandler, textResult, type ToolContext } from "./common.js";

/** Adapt the Shared Browser to what GeminiSpawner needs. */
export function spawnHostFor(browser: BrowserManager): SpawnHost {
  return {
    isChrome: () => browser.isChrome,
    hold: () => browser.hold(),
    withNewTab: (then) =>
      browser.exclusive(async () => {
        const tab: GeminiTab = new PlaywrightGeminiTab((await browser.newPage()) as ConstructorParameters<typeof PlaywrightGeminiTab>[0]);
        try {
          return { tab, value: await then(tab) };
        } catch (err) {
          await tab.close().catch(() => {});
          throw err;
        }
      }),
  };
}

const spawners = new WeakMap<BrowserManager, GeminiSpawner>();

/** One spawner per Shared Browser, so the Spawned Chat limit covers every client. */
export function spawnerFor(browser: BrowserManager): GeminiSpawner {
  let spawner = spawners.get(browser);
  if (!spawner) {
    spawner = new GeminiSpawner(spawnHostFor(browser));
    spawners.set(browser, spawner);
  }
  return spawner;
}

function render(result: ChatResult): string {
  const head =
    result.status === "done"
      ? `Gemini replied (${result.format}).`
      : result.status === "timeout"
        ? "Timed out before Gemini finished. Partial reply below; call gemini_read_chat with chatUrl later for the rest."
        : "Gemini is still writing. Partial reply below; call gemini_read_chat again later.";
  return `${head}\nchatUrl: ${result.chatUrl}\n\n${result.reply || "(no reply text yet)"}`;
}

const asToolError = async <T>(p: Promise<T>): Promise<T> => {
  try {
    return await p;
  } catch (err) {
    if (err instanceof SpawnError) throw new ToolError(err.message);
    throw err;
  }
};

export function registerGeminiTools(ctx: ToolContext, spawner: GeminiSpawner): void {
  const { server } = ctx;

  server.registerTool(
    "gemini_spawn_chat",
    {
      title: "Spawn Gemini chat",
      description: `Start a new Gemini conversation (a Spawned Chat) in the shared browser, send it the prompt, wait for the reply and return it as markdown with the chat's URL. Uses the signed-in Google account's default model. The new chat has none of your context: put everything it needs in the prompt. At most ${MAX_SPAWNED_CHATS} run at once. On timeout the partial reply is returned; fetch the rest with gemini_read_chat.`,
      inputSchema: {
        prompt: z.string().min(1).max(100_000).describe("The full prompt for the new chat."),
        timeout_seconds: z
          .number()
          .int()
          .min(10)
          .max(MAX_TIMEOUT_MS / 1000)
          .default(DEFAULT_TIMEOUT_MS / 1000)
          .describe(`How long to wait for the reply (default ${DEFAULT_TIMEOUT_MS / 1000}, max ${MAX_TIMEOUT_MS / 1000}).`),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args, extra) =>
      safeHandler("gemini_spawn_chat", async ({ prompt, timeout_seconds }: { prompt: string; timeout_seconds: number }) => {
        const result = await asToolError(spawner.spawn(prompt, timeout_seconds * 1000, extra.signal));
        return textResult(render(result), { ...result });
      })(args),
  );

  server.registerTool(
    "gemini_read_chat",
    {
      title: "Read Gemini chat",
      description:
        "Read the latest reply in a Gemini chat by its URL (the chatUrl from gemini_spawn_chat), e.g. after a timeout. Waits up to 30s if the reply is still being written.",
      inputSchema: {
        chat_url: z.string().url().describe("https://gemini.google.com/app/<id>"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, extra) =>
      safeHandler("gemini_read_chat", async ({ chat_url }: { chat_url: string }) => {
        const result = await asToolError(spawner.read(chat_url, extra.signal));
        return textResult(render(result), { ...result });
      })(args),
  );
}
