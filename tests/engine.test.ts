import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerSync, QUIET_MS, RETRY_MS, SEND_EVERY_MS, type SyncHost } from "../client/sync.ts";
import type { Draft } from "../shared/drafts.ts";

const LAT = 15;
const AGENT = "agent-1";

class FakeDaemon {
  readonly drafts = new Map<string, Draft>();
  rev = Date.now();
  readonly clients = new Set<App>();
  readonly puts: string[] = [];

  put(app: App, input: { agentId: string; text: string; origin: string }): Promise<{ rev: number }> {
    return new Promise<{ rev: number }>((resolve, reject) => {
      setTimeout(() => {
        if (!app.online) {
          reject(new Error("offline"));
          return;
        }
        this.puts.push(`${app.name}:${JSON.stringify(input.text)}`);
        const cur = this.drafts.get(input.agentId);
        if (cur?.text === input.text) {
          resolve({ rev: cur.rev });
          return;
        }
        const draft: Draft = { ...input, rev: ++this.rev };
        this.drafts.set(input.agentId, draft);
        for (const client of this.clients) {
          if (client.online) setTimeout(() => client.sync.receive(draft), LAT);
        }
        resolve({ rev: draft.rev });
      }, LAT);
    });
  }
}

class App {
  readonly name: string;
  readonly daemon: FakeDaemon;
  prompt = "";
  mounted = false;
  online = true;
  unmount: (() => void) | null = null;
  readonly sync: ComposerSync;

  constructor(name: string, daemon: FakeDaemon) {
    this.name = name;
    this.daemon = daemon;
    const readPrompt = () => this.prompt;
    const host: SyncHost = {
      composer: () => ({
        get prompt() {
          return readPrompt();
        },
        setPrompt: (text: string) => this.set(text),
      }),
      put: (input) => daemon.put(this, input),
      now: () => Date.now(),
    };
    this.sync = new ComposerSync(host);
    daemon.clients.add(this);
    setTimeout(() => this.sync.snapshot([...daemon.drafts.values()]), LAT);
  }

  set(text: string) {
    this.prompt = text;
    // A React effect runs after render.
    if (this.mounted) setTimeout(() => this.mounted && this.sync.observe(AGENT, this.prompt), 1);
  }

  mount() {
    this.mounted = true;
    this.unmount = this.sync.mount(AGENT);
    setTimeout(() => this.mounted && this.sync.observe(AGENT, this.prompt), 1);
  }

  hide() {
    this.mounted = false;
    this.unmount?.();
  }

  async type(text: string, gap = 40) {
    for (const ch of text) {
      this.set(this.prompt + ch);
      await vi.advanceTimersByTimeAsync(gap);
    }
  }

  goOffline() {
    this.online = false;
  }

  reconnect() {
    this.online = true;
    setTimeout(() => this.sync.snapshot([...this.daemon.drafts.values()]), LAT);
  }
}

const activeApps: App[] = [];

async function createPair() {
  const daemon = new FakeDaemon();
  const pc = new App("pc", daemon);
  const phone = new App("phone", daemon);
  activeApps.push(pc, phone);
  await vi.advanceTimersByTimeAsync(50);
  pc.mount();
  phone.mount();
  await vi.advanceTimersByTimeAsync(20);
  return { daemon, pc, phone };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  for (const app of activeApps) app.sync.stop();
  activeApps.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ComposerSync", () => {
  it("syncs typing from PC to phone with throttling and no echo", async () => {
    const { daemon, pc, phone } = await createPair();

    await pc.type("hello world");
    await vi.advanceTimersByTimeAsync(SEND_EVERY_MS + 150);

    expect(phone.prompt).toBe("hello world");
    expect(daemon.puts.some((p) => p.startsWith("phone:"))).toBe(false);
    expect(daemon.puts.length).toBeGreaterThan(0);
    expect(daemon.puts.length).toBeLessThan(11);
  });

  it("syncs typing from phone back to PC after the quiet window", async () => {
    const { pc, phone } = await createPair();

    await pc.type("hello world");
    await vi.advanceTimersByTimeAsync(SEND_EVERY_MS + 150 + QUIET_MS);

    await phone.type("!!");
    await vi.advanceTimersByTimeAsync(SEND_EVERY_MS + 150);

    expect(pc.prompt).toBe("hello world!!");
  });

  it("clears the phone composer when the PC sends and empties its prompt", async () => {
    const { pc, phone } = await createPair();

    await pc.type("hello world");
    await vi.advanceTimersByTimeAsync(SEND_EVERY_MS + 150 + QUIET_MS);

    pc.set("");
    await vi.advanceTimersByTimeAsync(SEND_EVERY_MS + 150);

    expect(phone.prompt).toBe("");
  });

  it("delivers text to a hidden tab and sends nothing when mounting it again", async () => {
    const { daemon, pc, phone } = await createPair();

    phone.hide();
    const before = daemon.puts.length;
    await pc.type("draft for later");
    await vi.advanceTimersByTimeAsync(SEND_EVERY_MS + 150);

    expect(phone.prompt).toBe("draft for later");

    phone.mount();
    await vi.advanceTimersByTimeAsync(SEND_EVERY_MS + 150);

    expect(daemon.puts.slice(before).every((p) => p.startsWith("pc:"))).toBe(true);
  });

  it("treats a stale local draft on mount as a baseline and adopts newer daemon text", async () => {
    const daemon = new FakeDaemon();
    const pc = new App("pc", daemon);
    const phone = new App("phone", daemon);
    activeApps.push(pc, phone);

    // Phone opens a tab holding an old local draft while the daemon has nothing yet: must not send it.
    phone.prompt = "stale local draft";
    await vi.advanceTimersByTimeAsync(50);
    phone.mount();
    await vi.advanceTimersByTimeAsync(SEND_EVERY_MS + 150);
    expect(daemon.puts).toHaveLength(0);
    expect(phone.prompt).toBe("stale local draft");

    // Another device with a stale local draft mounts after the daemon already has newer text: adopts daemon text without sending.
    pc.mount();
    await vi.advanceTimersByTimeAsync(20);
    await pc.type("newer from pc");
    await vi.advanceTimersByTimeAsync(SEND_EVERY_MS + 150);

    const latePhone = new App("late-phone", daemon);
    activeApps.push(latePhone);
    latePhone.prompt = "very old draft";
    await vi.advanceTimersByTimeAsync(50);
    latePhone.mount();
    await vi.advanceTimersByTimeAsync(SEND_EVERY_MS + 150);

    expect(latePhone.prompt).toBe("newer from pc");
    expect(daemon.puts.some((p) => p.startsWith("late-phone:"))).toBe(false);
  });

  it("catches up an offline phone on reconnect", async () => {
    const { pc, phone } = await createPair();

    await pc.type("draft for later");
    await vi.advanceTimersByTimeAsync(SEND_EVERY_MS + 150 + QUIET_MS);

    phone.goOffline();
    pc.set("");
    await vi.advanceTimersByTimeAsync(100);
    await pc.type("while you slept");
    await vi.advanceTimersByTimeAsync(SEND_EVERY_MS + 150);

    expect(phone.prompt).toBe("draft for later");

    phone.reconnect();
    await vi.advanceTimersByTimeAsync(SEND_EVERY_MS + 150);

    expect(phone.prompt).toBe("while you slept");
  });

  it("keeps an offline edit and sends it to the PC on reconnect", async () => {
    const { pc, phone } = await createPair();

    await pc.type("while you slept");
    await vi.advanceTimersByTimeAsync(SEND_EVERY_MS + 150 + QUIET_MS);

    phone.goOffline();
    await phone.type(" + offline edit");
    await vi.advanceTimersByTimeAsync(SEND_EVERY_MS + 150);

    phone.reconnect();
    await vi.advanceTimersByTimeAsync(600);

    expect(phone.prompt).toBe("while you slept + offline edit");
    expect(pc.prompt).toBe("while you slept + offline edit");
  });

  it("converges concurrent typing on one text matching the daemon with no ping-pong afterwards", async () => {
    const { daemon, pc, phone } = await createPair();

    for (let i = 0; i < 4; i++) {
      setTimeout(() => pc.set(`${pc.prompt}a`), i * 60);
      setTimeout(() => phone.set(`${phone.prompt}b`), i * 70);
    }
    await vi.advanceTimersByTimeAsync(4 * 70 + QUIET_MS + 800);

    expect(pc.prompt).toBe(phone.prompt);
    expect(pc.prompt.length).toBeGreaterThan(0);
    expect(daemon.drafts.get(AGENT)?.text).toBe(pc.prompt);

    const settled = daemon.puts.length;
    await vi.advanceTimersByTimeAsync(QUIET_MS + 500);

    expect(daemon.puts.length).toBe(settled);
  });

  it("retries a failed put after RETRY_MS and syncs once the daemon is reachable again", async () => {
    const { daemon, pc, phone } = await createPair();

    pc.goOffline();
    pc.set("retry me");
    await vi.advanceTimersByTimeAsync(SEND_EVERY_MS + LAT + 10);

    expect(daemon.drafts.get(AGENT)).toBeUndefined();
    expect(console.warn).toHaveBeenCalledWith("[composer-sync] send failed, retrying: offline");

    // Re-enable network without triggering a reconnect snapshot to exercise the RETRY_MS timer.
    pc.online = true;
    await vi.advanceTimersByTimeAsync(RETRY_MS - 50);
    expect(daemon.drafts.get(AGENT)).toBeUndefined();

    await vi.advanceTimersByTimeAsync(100);
    expect(daemon.drafts.get(AGENT)?.text).toBe("retry me");
    expect(phone.prompt).toBe("retry me");
  });

  it("cancels pending send and apply timers and ignores further events after stop()", async () => {
    const { daemon, pc, phone } = await createPair();

    // Cancel a pending outgoing send timer.
    pc.set("unsent");
    await vi.advanceTimersByTimeAsync(10);
    pc.sync.stop();
    await vi.advanceTimersByTimeAsync(SEND_EVERY_MS + RETRY_MS);
    expect(daemon.puts).toHaveLength(0);
    expect(phone.prompt).toBe("");

    // Cancel a pending quiet-window apply timer on another instance.
    const pc2 = new App("pc2", daemon);
    activeApps.push(pc2);
    await vi.advanceTimersByTimeAsync(50);
    pc2.mount();
    await vi.advanceTimersByTimeAsync(20);

    pc2.set("local edit");
    await vi.advanceTimersByTimeAsync(SEND_EVERY_MS + 2 * LAT + 20);
    expect(phone.prompt).toBe("local edit");

    // Receive a remote update while pc2 is still inside QUIET_MS, then stop pc2 before apply fires.
    pc2.sync.receive({ agentId: AGENT, text: "remote edit", rev: daemon.rev + 10, origin: "other" });
    expect(pc2.prompt).toBe("local edit");
    pc2.sync.stop();

    await vi.advanceTimersByTimeAsync(QUIET_MS + 500);
    expect(pc2.prompt).toBe("local edit");

    // Post-stop calls are ignored.
    const putsBefore = daemon.puts.length;
    pc2.sync.observe(AGENT, "after stop");
    pc2.sync.receive({ agentId: AGENT, text: "ignored", rev: daemon.rev + 20, origin: "other" });
    pc2.sync.snapshot([{ agentId: AGENT, text: "ignored snapshot", rev: daemon.rev + 30, origin: "other" }]);
    await vi.advanceTimersByTimeAsync(QUIET_MS + SEND_EVERY_MS + 100);
    expect(pc2.prompt).toBe("local edit");
    expect(daemon.puts.length).toBe(putsBefore);
  });
});
