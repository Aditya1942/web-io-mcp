import { log } from "../util/logger.js";

export const GEMINI_APP_URL = "https://gemini.google.com/app";
export const MAX_SPAWNED_CHATS = 20;
export const DEFAULT_TIMEOUT_MS = 5 * 60_000;
export const MAX_TIMEOUT_MS = 15 * 60_000;
const POLL_MS = 1_000;
/** A reply counts as finished after this many polls in a row with nothing generating. */
const SETTLED_POLLS = 2;
/** How long gemini_read_chat waits for an open chat to finish before returning what it has. */
const READ_WAIT_MS = 30_000;

/** Thrown for problems the caller should see as-is (sign-in needed, limit reached, ...). */
export class SpawnError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpawnError";
  }
}

/** One browser tab showing Gemini. The real one drives Playwright; tests use a fake. */
export interface GeminiTab {
  /** Load a Gemini URL and wait until the prompt box (or a sign-in prompt) is showing. */
  open(url: string): Promise<void>;
  signedIn(): Promise<boolean>;
  /** Type the prompt into the box and send it. */
  send(prompt: string): Promise<void>;
  /** generating: a reply is still being written. replies: model replies on the page. */
  state(): Promise<{ generating: boolean; replies: number }>;
  url(): string;
  /** The last reply as markdown, from Gemini's Copy button; undefined if that failed. */
  copyLastReply(): Promise<string | undefined>;
  /** The last reply's visible text ("" if none). */
  lastReplyText(): Promise<string>;
  close(): Promise<void>;
}

/** What the spawner needs from the Shared Browser. */
export interface SpawnHost {
  /** Open a tab; runs inside the browser call queue together with `then`. */
  withNewTab<T>(then: (tab: GeminiTab) => Promise<T>): Promise<{ tab: GeminiTab; value: T }>;
  /** True when the open browser is installed Google Chrome. */
  isChrome(): boolean;
  /** Keep the browser open until the returned function is called. */
  hold(): () => void;
}

export type ChatStatus = "done" | "timeout" | "running";

export interface ChatResult {
  status: ChatStatus;
  chatUrl: string;
  reply: string;
  /** "markdown" from the Copy button, "text" from the page when that failed. */
  format: "markdown" | "text";
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

const SIGN_IN_HINT =
  "Gemini is not signed in to Google. The user must stop web-io-mcp, run `web-io-mcp --browser-login` (or `npm start -- --browser-login`), sign in to Google in the Chrome window, quit Chrome, and start the server again.";
const NEEDS_CHROME =
  "Spawned Chats need Google Chrome (Gemini does not answer in bundled Chromium). Install Chrome or set MCP_BROWSER_CHROME_PATH.";

/** Starts Spawned Chats: new Gemini conversations seeded with a prompt, whose reply goes back to the caller. */
export class GeminiSpawner {
  private active = 0;

  constructor(
    private readonly host: SpawnHost,
    private readonly pollMs = POLL_MS,
  ) {}

  get running(): number {
    return this.active;
  }

  async spawn(prompt: string, timeoutMs: number, signal?: AbortSignal): Promise<ChatResult> {
    if (!prompt.trim()) throw new SpawnError("prompt is empty.");
    return this.withSlot(signal, async () => {
      const deadline = Date.now() + timeoutMs;
      const tab = await this.openTab(GEMINI_APP_URL, (t) => t.send(prompt));
      try {
        return await this.collect(tab, deadline, "timeout", signal);
      } finally {
        await tab.close().catch(() => {});
      }
    });
  }

  /** Read the last reply of an existing chat, waiting briefly if it is still being written. */
  async read(chatUrl: string, signal?: AbortSignal): Promise<ChatResult> {
    if (!/^https:\/\/gemini\.google\.com\/app\/[\w-]+\/?$/.test(chatUrl)) {
      throw new SpawnError(`Not a Gemini chat URL: ${chatUrl} (expected ${GEMINI_APP_URL}/<id>).`);
    }
    return this.withSlot(signal, async () => {
      const tab = await this.openTab(chatUrl, async () => {});
      try {
        return await this.collect(tab, Date.now() + READ_WAIT_MS, "running", signal);
      } finally {
        await tab.close().catch(() => {});
      }
    });
  }

  private async withSlot<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    if (this.active >= MAX_SPAWNED_CHATS) {
      throw new SpawnError(`${MAX_SPAWNED_CHATS} Spawned Chats are already running. Wait for one to finish and retry.`);
    }
    signal?.throwIfAborted();
    this.active++;
    const release = this.host.hold();
    try {
      return await fn();
    } finally {
      this.active--;
      release();
    }
  }

  /** Open a tab at `url`, check Chrome and sign-in, then run `then` (e.g. send the prompt) inside the queue. */
  private async openTab(url: string, then: (tab: GeminiTab) => Promise<void>): Promise<GeminiTab> {
    const { tab } = await this.host.withNewTab(async (t) => {
      if (!this.host.isChrome()) throw new SpawnError(NEEDS_CHROME);
      await t.open(url);
      if (!(await t.signedIn())) throw new SpawnError(SIGN_IN_HINT);
      await then(t);
    });
    return tab;
  }

  /** Poll until the last reply is finished or the deadline passes. */
  private async collect(tab: GeminiTab, deadline: number, lateStatus: ChatStatus, signal?: AbortSignal): Promise<ChatResult> {
    let settled = 0;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      const { generating, replies } = await tab.state();
      settled = !generating && replies > 0 ? settled + 1 : 0;
      if (settled >= SETTLED_POLLS) {
        const markdown = await tab.copyLastReply().catch((err) => {
          log.debug(`gemini copy failed: ${(err as Error).message}`);
          return undefined;
        });
        if (markdown?.trim()) return { status: "done", chatUrl: tab.url(), reply: markdown, format: "markdown" };
        return { status: "done", chatUrl: tab.url(), reply: await tab.lastReplyText(), format: "text" };
      }
      await sleep(Math.min(this.pollMs, Math.max(0, deadline - Date.now())), signal);
    }
    return { status: lateStatus, chatUrl: tab.url(), reply: await tab.lastReplyText().catch(() => ""), format: "text" };
  }
}

/** The parts of a Playwright Page the real GeminiTab uses. In-page code is passed as strings (no DOM types here). */
interface PageLike {
  goto(url: string, options?: { waitUntil?: "domcontentloaded" }): Promise<unknown>;
  url(): string;
  addInitScript(script: string): Promise<void>;
  waitForFunction(expression: string, arg?: unknown, options?: { timeout?: number }): Promise<unknown>;
  evaluate(expression: string): Promise<unknown>;
  locator(selector: string): {
    first(): { click(): Promise<void> };
    last(): {
      getByRole(role: "button", o: { name: string; exact?: boolean }): { click(o?: { timeout?: number }): Promise<void> };
    };
  };
  keyboard: { insertText(text: string): Promise<void>; press(key: string): Promise<void> };
  close(): Promise<void>;
}

const PROMPT_BOX = "rich-textarea [contenteditable=true]";
const LOAD_TIMEOUT_MS = 30_000;

// Capture what the Copy button writes instead of touching the system clipboard
// (parallel Spawned Chats would race on it, and it is the user's clipboard).
const CAPTURE_CLIPBOARD = `(() => {
  const c = navigator.clipboard;
  if (!c) return;
  c.writeText = async (t) => { window.__webIoCopied = t; };
  c.write = async (items) => {
    for (const item of items) {
      if (item.types.includes("text/plain")) window.__webIoCopied = await (await item.getType("text/plain")).text();
    }
  };
})()`;
const LOADED = `location.hostname !== "gemini.google.com" || !!document.querySelector(${JSON.stringify(PROMPT_BOX)})`;
const SIGNED_IN = `location.hostname === "gemini.google.com" &&
  ![...document.querySelectorAll("a, button")].some((el) =>
    /^sign in$/i.test((el.getAttribute("aria-label") || el.textContent || "").trim()))`;
// A reply is finished once nothing in it is aria-busy and its Copy button has appeared.
// (The Stop button is not reliable: it can stay visible after the reply is done.)
const STATE = `(() => {
  const replies = document.querySelectorAll("model-response");
  const last = replies[replies.length - 1];
  const finished = !!last && !last.querySelector("[aria-busy='true']") &&
    !!last.querySelector("button[aria-label='Copy']");
  return {
    generating: !!document.querySelector("pending-response") || (!!last && !finished),
    replies: replies.length,
  };
})()`;
const LAST_REPLY_TEXT = `(() => {
  const replies = document.querySelectorAll("model-response");
  const last = replies[replies.length - 1];
  const body = (last && last.querySelector("message-content")) || last;
  return body ? body.innerText.trim() : "";
})()`;

/** Gemini's real web page, driven through Playwright. Selectors were checked against Gemini in December 2026. */
export class PlaywrightGeminiTab implements GeminiTab {
  constructor(private readonly page: PageLike) {}

  async open(url: string): Promise<void> {
    await this.page.addInitScript(CAPTURE_CLIPBOARD);
    await this.page.goto(url, { waitUntil: "domcontentloaded" });
    await this.page.waitForFunction(LOADED, undefined, { timeout: LOAD_TIMEOUT_MS });
  }

  async signedIn(): Promise<boolean> {
    return (await this.page.evaluate(SIGNED_IN)) === true;
  }

  async send(prompt: string): Promise<void> {
    await this.page.locator(PROMPT_BOX).first().click();
    await this.page.keyboard.insertText(prompt);
    await this.page.keyboard.press("Enter");
  }

  async state(): Promise<{ generating: boolean; replies: number }> {
    return (await this.page.evaluate(STATE)) as { generating: boolean; replies: number };
  }

  url(): string {
    return this.page.url();
  }

  async copyLastReply(): Promise<string | undefined> {
    await this.page.evaluate("window.__webIoCopied = undefined");
    await this.page.locator("model-response").last().getByRole("button", { name: "Copy", exact: true }).click({ timeout: 5_000 });
    for (let i = 0; i < 20; i++) {
      const copied = await this.page.evaluate("window.__webIoCopied");
      if (typeof copied === "string") return copied;
      await sleep(100);
    }
    return undefined;
  }

  async lastReplyText(): Promise<string> {
    return String((await this.page.evaluate(LAST_REPLY_TEXT)) ?? "");
  }

  close(): Promise<void> {
    return this.page.close();
  }
}
