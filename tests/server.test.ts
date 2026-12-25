import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { connectRuntime, type Daemon } from "paseo-plugin-core/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.ts";
import { type Draft, MAX_TEXT, putDraftRpc, watchDrafts } from "../shared/drafts.ts";

type WatchEvent = { kind: "snapshot"; drafts: Draft[] } | { kind: "draft"; draft: Draft };
type PutInput = { agentId: string; text: string; origin: string };
type PutHandler = (input: PutInput, context: unknown) => Promise<{ rev: number }>;
type WatchContext = { push: (event: WatchEvent) => Promise<void>; signal: AbortSignal; paseo: Daemon | undefined };
type WatchHandler = (input: Record<string, never>, context: WatchContext) => void | Promise<void>;
type ArchiveHandler = (payload: { agent: { id: string } }) => Promise<void>;
type OpenHandler = (payload: unknown, context: { paseo: Daemon }) => Promise<void>;

const disposers: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

function startServer(paseo?: Daemon) {
  let putHandler: PutHandler | null = null;
  let watchHandler: WatchHandler | null = null;
  let openHandler: OpenHandler | null = null;
  const archiveHooks = new Set<ArchiveHandler>();

  const server = {
    handle(contract: { name: string }, handler: unknown) {
      if (contract.name === "composer-sync.put") putHandler = handler as PutHandler;
      else if (contract.name === "composer-sync.watch") watchHandler = handler as WatchHandler;
      else throw new Error(`unexpected handler: ${contract.name}`);
    },
    addHook(name: string, handler: unknown) {
      if (name === "agent.open.before") {
        openHandler = handler as OpenHandler;
        return () => {
          openHandler = null;
        };
      }
      if (name !== "agent.archive.after") throw new Error(`unexpected hook: ${name}`);
      const fn = handler as ArchiveHandler;
      archiveHooks.add(fn);
      return () => {
        archiveHooks.delete(fn);
      };
    },
  };

  const dispose = contribute(server as unknown as PluginServerContext);
  disposers.push(dispose);

  return {
    async open() {
      if (!paseo || !openHandler) throw new Error("Missing runtime registration on agent open");
      await openHandler({}, { paseo });
    },
    async put(input: PutInput) {
      if (!putHandler) throw new Error("put handler not registered");
      return putHandler(input, { paseo });
    },
    watch(signal?: AbortSignal) {
      if (!watchHandler) throw new Error("watch handler not registered");
      const controller = new AbortController();
      const activeSignal = signal ?? controller.signal;
      const events: WatchEvent[] = [];
      const done = Promise.resolve(
        watchHandler(
          {},
          {
            push: async (event) => {
              events.push(event);
            },
            signal: activeSignal,
            paseo,
          },
        ),
      );
      return {
        events,
        done,
        abort: () => controller.abort(),
      };
    },
    async archive(agentId: string) {
      for (const hook of archiveHooks) await hook({ agent: { id: agentId } });
    },
    archiveHookCount: () => archiveHooks.size,
    dispose,
  };
}

describe("composer-sync server", () => {
  it("monotonically increases rev on changes and deduplicates unchanged text", async () => {
    const srv = startServer();
    const sub = srv.watch();

    const first = await srv.put({ agentId: "a1", text: "hello", origin: "pc" });
    const dup = await srv.put({ agentId: "a1", text: "hello", origin: "phone" });
    const second = await srv.put({ agentId: "a1", text: "hello!", origin: "pc" });
    const other = await srv.put({ agentId: "a2", text: "other", origin: "pc" });

    expect(dup.rev).toBe(first.rev);
    expect(second.rev).toBeGreaterThan(first.rev);
    expect(other.rev).toBeGreaterThan(second.rev);
    expect(sub.events).toEqual([
      { kind: "snapshot", drafts: [] },
      { kind: "draft", draft: { agentId: "a1", text: "hello", origin: "pc", rev: first.rev } },
      { kind: "draft", draft: { agentId: "a1", text: "hello!", origin: "pc", rev: second.rev } },
      { kind: "draft", draft: { agentId: "a2", text: "other", origin: "pc", rev: other.rev } },
    ]);

    sub.abort();
    await sub.done;
  });

  it("keeps empty-string clears so reconnecting apps receive them in the snapshot", async () => {
    const srv = startServer();

    const first = await srv.put({ agentId: "a1", text: "draft", origin: "pc" });
    const cleared = await srv.put({ agentId: "a1", text: "", origin: "pc" });
    expect(cleared.rev).toBeGreaterThan(first.rev);

    const reconnecting = srv.watch();
    expect(reconnecting.events).toEqual([{ kind: "snapshot", drafts: [{ agentId: "a1", text: "", origin: "pc", rev: cleared.rev }] }]);

    reconnecting.abort();
    await reconnecting.done;
  });

  it("sends initial snapshot and broadcasts updates to all active subscribers", async () => {
    const srv = startServer();
    const initial = await srv.put({ agentId: "a1", text: "existing", origin: "pc" });

    const sub1 = srv.watch();
    const sub2 = srv.watch();
    const expectedSnapshot: WatchEvent = {
      kind: "snapshot",
      drafts: [{ agentId: "a1", text: "existing", origin: "pc", rev: initial.rev }],
    };
    expect(sub1.events).toEqual([expectedSnapshot]);
    expect(sub2.events).toEqual([expectedSnapshot]);

    const updated = await srv.put({ agentId: "a1", text: "updated", origin: "phone" });
    const expectedDraft: WatchEvent = {
      kind: "draft",
      draft: { agentId: "a1", text: "updated", origin: "phone", rev: updated.rev },
    };
    expect(sub1.events[1]).toEqual(expectedDraft);
    expect(sub2.events[1]).toEqual(expectedDraft);

    sub1.abort();
    sub2.abort();
    await Promise.all([sub1.done, sub2.done]);
  });

  it("settles immediately on an already-aborted signal without leaking a listener", async () => {
    const srv = startServer();
    await srv.put({ agentId: "a1", text: "existing", origin: "pc" });

    const controller = new AbortController();
    controller.abort();
    const sub = srv.watch(controller.signal);

    await sub.done;
    expect(sub.events).toEqual([]);

    await srv.put({ agentId: "a1", text: "after", origin: "pc" });
    expect(sub.events).toEqual([]);
  });

  it("removes a subscriber's listener and settles when its signal aborts", async () => {
    const srv = startServer();
    const sub1 = srv.watch();
    const sub2 = srv.watch();

    sub1.abort();
    await sub1.done;

    const updated = await srv.put({ agentId: "a1", text: "only for sub2", origin: "pc" });
    expect(sub1.events).toEqual([{ kind: "snapshot", drafts: [] }]);
    expect(sub2.events).toEqual([
      { kind: "snapshot", drafts: [] },
      { kind: "draft", draft: { agentId: "a1", text: "only for sub2", origin: "pc", rev: updated.rev } },
    ]);

    sub2.abort();
    await sub2.done;
  });

  it("drops an agent's draft on agent.archive.after", async () => {
    const srv = startServer();
    const r1 = await srv.put({ agentId: "a1", text: "bye", origin: "pc" });
    const r2 = await srv.put({ agentId: "a2", text: "stay", origin: "pc" });

    await srv.archive("a1");

    const sub = srv.watch();
    expect(sub.events).toEqual([{ kind: "snapshot", drafts: [{ agentId: "a2", text: "stay", origin: "pc", rev: r2.rev }] }]);

    // Re-putting the same text after archive allocates a new revision instead of returning the dropped one.
    const r3 = await srv.put({ agentId: "a1", text: "bye", origin: "pc" });
    expect(r3.rev).toBeGreaterThan(r1.rev);

    sub.abort();
    await sub.done;
  });

  it("unregisters hooks and clears listeners and drafts on plugin dispose", async () => {
    const srv = startServer();
    await srv.put({ agentId: "a1", text: "before dispose", origin: "pc" });
    const sub = srv.watch();
    expect(srv.archiveHookCount()).toBe(1);

    await srv.dispose();
    expect(srv.archiveHookCount()).toBe(0);

    // Dispose cleared previously stored drafts.
    const fresh = srv.watch();
    expect(fresh.events).toEqual([{ kind: "snapshot", drafts: [] }]);
    fresh.abort();
    await fresh.done;

    // Previously registered listener no longer receives updates.
    const eventsAfterWatch = sub.events.length;
    await srv.put({ agentId: "a2", text: "after dispose", origin: "pc" });
    expect(sub.events.length).toBe(eventsAfterWatch);
    sub.abort();
    await sub.done;
  });

  it("preserves wire contract names and validates putDraftRpc text length against MAX_TEXT", () => {
    expect(putDraftRpc.name).toBe("composer-sync.put");
    expect(watchDrafts.name).toBe("composer-sync.watch");
    expect(putDraftRpc.input.safeParse({ agentId: "a1", text: "x".repeat(MAX_TEXT), origin: "pc" }).success).toBe(true);
    expect(putDraftRpc.input.safeParse({ agentId: "a1", text: "x".repeat(MAX_TEXT + 1), origin: "pc" }).success).toBe(false);
  });
});

it("hosts other plugins across a leadership change without routing drafts through their hooks", async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), "composer-runtime-"));
  vi.stubEnv("HOME", root);
  vi.stubEnv("USERPROFILE", root);
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  const id = "hypnotox-peer";
  const composer = "hypnotox-composer-sync";
  const peer = join(root, "peer");
  await mkdir(join(peer, "server"), { recursive: true });
  await mkdir(join(peer, "node_modules"));
  await symlink(join(process.cwd(), "node_modules/paseo-plugin-core"), join(peer, "node_modules/paseo-plugin-core"), "junction");
  await writeFile(
    join(peer, "server/core.mjs"),
    `
    let intercepted = false;
    const deny = { guard() { intercepted = true; return false; } };
    export default {
      hooks: { "composer-sync.put": deny, "composer-sync.watch": deny },
      operations: { "peer.check": { validate() {}, execute() { return intercepted } } }
    };
  `,
  );
  const plugins = { [id]: { path: peer }, [composer]: { path: process.cwd() } };
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "test" } }) },
    config: { get: async () => ({ config: { plugins } }) },
  } as unknown as Daemon;
  const joinPeer = async () => {
    const runtime = await connectRuntime({ id, paseo });
    disposers.push(() => runtime.close());
    return runtime;
  };

  const first = await joinPeer();
  const server = startServer(paseo);
  await server.open();
  expect(first.status().leader).toBe(id);
  expect(first.status().participants).toContain(composer);
  const sub = server.watch();
  const edit = { agentId: "a1", text: "x".repeat(MAX_TEXT), origin: "phone" };
  const stored = await server.put(edit);
  expect(await first.invoke("peer.check", null)).toBe(false);
  await first.close();

  const second = await joinPeer();
  expect(second.status().leader).toBe(composer);
  expect(await server.put(edit)).toEqual(stored);
  const cleared = await server.put({ ...edit, text: "" });
  expect(cleared.rev).toBeGreaterThan(stored.rev);
  expect(sub.events).toEqual([
    { kind: "snapshot", drafts: [] },
    { kind: "draft", draft: { ...edit, ...stored } },
    { kind: "draft", draft: { ...edit, ...cleared, text: "" } },
  ]);
  expect(await second.invoke("peer.check", null)).toBe(false);
  sub.abort();
  await sub.done;
  await server.dispose();
  expect(second.status().participants).toEqual([id]);
});
