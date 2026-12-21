import { describe, expect, it } from "vitest";
import { GeminiSpawner, MAX_SPAWNED_CHATS, SpawnError, type GeminiTab, type SpawnHost } from "../src/browser/gemini.js";

/** A Gemini tab whose reply finishes after `replyAfterPolls` state() calls. */
class FakeTab implements GeminiTab {
  opened = "";
  sent = "";
  closed = false;
  polls = 0;
  currentUrl = "about:blank";

  constructor(
    private readonly opts: {
      signedIn?: boolean;
      replyAfterPolls?: number;
      markdown?: string | undefined;
      copyThrows?: boolean;
      text?: string;
    } = {},
  ) {}

  async open(url: string) {
    this.opened = url;
    this.currentUrl = url;
  }
  async signedIn() {
    return this.opts.signedIn ?? true;
  }
  async send(prompt: string) {
    this.sent = prompt;
    this.currentUrl = "https://gemini.google.com/app/abc123";
  }
  async state() {
    this.polls++;
    const finished = this.polls > (this.opts.replyAfterPolls ?? 1);
    return { generating: !finished, replies: this.polls > 0 ? 1 : 0 };
  }
  url() {
    return this.currentUrl;
  }
  async copyLastReply() {
    if (this.opts.copyThrows) throw new Error("no copy button");
    return "markdown" in this.opts ? this.opts.markdown : "* **done**";
  }
  async lastReplyText() {
    return this.opts.text ?? "plain text";
  }
  async close() {
    this.closed = true;
  }
}

class FakeHost implements SpawnHost {
  chrome = true;
  holds = 0;
  maxHolds = 0;
  tabs: FakeTab[] = [];

  constructor(private readonly makeTab: () => FakeTab = () => new FakeTab()) {}

  isChrome() {
    return this.chrome;
  }
  hold() {
    this.holds++;
    this.maxHolds = Math.max(this.maxHolds, this.holds);
    let done = false;
    return () => {
      if (!done) this.holds--;
      done = true;
    };
  }
  async withNewTab<T>(then: (tab: GeminiTab) => Promise<T>) {
    const tab = this.makeTab();
    this.tabs.push(tab);
    try {
      return { tab, value: await then(tab) };
    } catch (err) {
      await tab.close();
      throw err;
    }
  }
}

const POLL = 2;

describe("GeminiSpawner", () => {
  it("opens a new chat, sends the prompt and returns the markdown reply", async () => {
    const host = new FakeHost();
    const spawner = new GeminiSpawner(host, POLL);
    const result = await spawner.spawn("Summarise X", 5_000);
    expect(result).toEqual({
      status: "done",
      chatUrl: "https://gemini.google.com/app/abc123",
      reply: "* **done**",
      format: "markdown",
    });
    const tab = host.tabs[0]!;
    expect(tab.opened).toBe("https://gemini.google.com/app");
    expect(tab.sent).toBe("Summarise X");
    expect(tab.closed).toBe(true);
    expect(host.holds).toBe(0);
    expect(spawner.running).toBe(0);
  });

  it("waits until the reply has stopped generating", async () => {
    const host = new FakeHost(() => new FakeTab({ replyAfterPolls: 5 }));
    await new GeminiSpawner(host, POLL).spawn("p", 5_000);
    expect(host.tabs[0]!.polls).toBeGreaterThanOrEqual(7);
  });

  it("falls back to the page text when the Copy button fails or gives nothing", async () => {
    const thrown = await new GeminiSpawner(new FakeHost(() => new FakeTab({ copyThrows: true })), POLL).spawn("p", 5_000);
    expect(thrown).toMatchObject({ status: "done", reply: "plain text", format: "text" });
    const empty = await new GeminiSpawner(new FakeHost(() => new FakeTab({ markdown: undefined })), POLL).spawn("p", 5_000);
    expect(empty).toMatchObject({ reply: "plain text", format: "text" });
  });

  it("returns the partial reply and chat URL on timeout, and closes the tab", async () => {
    const host = new FakeHost(() => new FakeTab({ replyAfterPolls: 1_000_000, text: "half an ans" }));
    const result = await new GeminiSpawner(host, POLL).spawn("p", 50);
    expect(result).toEqual({
      status: "timeout",
      chatUrl: "https://gemini.google.com/app/abc123",
      reply: "half an ans",
      format: "text",
    });
    expect(host.tabs[0]!.closed).toBe(true);
    expect(host.holds).toBe(0);
  });

  it("refuses when Gemini is not signed in, without sending, and closes the tab", async () => {
    const host = new FakeHost(() => new FakeTab({ signedIn: false }));
    await expect(new GeminiSpawner(host, POLL).spawn("p", 5_000)).rejects.toThrow(/not signed in.*--browser-login/);
    expect(host.tabs[0]!.sent).toBe("");
    expect(host.tabs[0]!.closed).toBe(true);
    expect(host.holds).toBe(0);
  });

  it("refuses when the browser is not Google Chrome", async () => {
    const host = new FakeHost();
    host.chrome = false;
    await expect(new GeminiSpawner(host, POLL).spawn("p", 5_000)).rejects.toThrow(/need Google Chrome/);
    expect(host.tabs[0]!.opened).toBe("");
  });

  it(`runs at most ${MAX_SPAWNED_CHATS} at once`, async () => {
    const host = new FakeHost(() => new FakeTab({ replyAfterPolls: 10 }));
    const spawner = new GeminiSpawner(host, POLL);
    const running = Array.from({ length: MAX_SPAWNED_CHATS }, () => spawner.spawn("p", 5_000));
    await expect(spawner.spawn("one too many", 5_000)).rejects.toBeInstanceOf(SpawnError);
    expect(spawner.running).toBe(MAX_SPAWNED_CHATS);
    await Promise.all(running);
    expect(spawner.running).toBe(0);
    expect(host.maxHolds).toBe(MAX_SPAWNED_CHATS);
    await expect(spawner.spawn("now fine", 5_000)).resolves.toMatchObject({ status: "done" });
  });

  it("stops waiting when the request is cancelled", async () => {
    const host = new FakeHost(() => new FakeTab({ replyAfterPolls: 1_000_000 }));
    const abort = new AbortController();
    const pending = new GeminiSpawner(host, POLL).spawn("p", 60_000, abort.signal);
    setTimeout(() => abort.abort(new Error("cancelled")), 20);
    await expect(pending).rejects.toThrow("cancelled");
    expect(host.tabs[0]!.closed).toBe(true);
    expect(host.holds).toBe(0);
  });

  it("reads an existing chat by URL and refuses other URLs", async () => {
    const host = new FakeHost();
    const spawner = new GeminiSpawner(host, POLL);
    const result = await spawner.read("https://gemini.google.com/app/abc123");
    expect(result).toMatchObject({ status: "done", reply: "* **done**" });
    expect(host.tabs[0]!.opened).toBe("https://gemini.google.com/app/abc123");
    expect(host.tabs[0]!.sent).toBe("");
    await expect(spawner.read("https://evil.example/app/abc")).rejects.toThrow(/Not a Gemini chat URL/);
    await expect(spawner.read("https://gemini.google.com/app")).rejects.toThrow(/Not a Gemini chat URL/);
  });

  it("rejects an empty prompt", async () => {
    await expect(new GeminiSpawner(new FakeHost(), POLL).spawn("   ", 5_000)).rejects.toThrow(/empty/);
  });
});
