import type { PluginServerContext } from "@getpaseo/plugin/server";
import { type Draft, putDraftRpc, watchDrafts } from "./shared/drafts.js";

/**
 * Holds the latest composer text per running session and hands it to every connected app. Memory
 * only: after a daemon restart each app keeps its own Paseo draft until someone types again.
 */
export default function contribute(server: PluginServerContext) {
  const drafts = new Map<string, Draft>();
  const listeners = new Set<(draft: Draft) => void>();
  let rev = Date.now();

  server.handle(putDraftRpc, async ({ agentId, text, origin }) => {
    const current = drafts.get(agentId);
    if (current?.text === text) return { rev: current.rev };
    // A cleared draft stays as "", so an app that slept through the clear still empties its composer.
    const draft: Draft = { agentId, text, origin, rev: ++rev };
    drafts.set(agentId, draft);
    for (const listener of listeners) listener(draft);
    return { rev: draft.rev };
  });

  // The promise stays pending while the app listens: settling it would close the subscription.
  server.handle(watchDrafts, async (_input, { push, signal }) => {
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const listener = (draft: Draft) => void push({ kind: "draft", draft });
      listeners.add(listener);
      signal.addEventListener(
        "abort",
        () => {
          listeners.delete(listener);
          resolve();
        },
        { once: true },
      );
      void push({ kind: "snapshot", drafts: [...drafts.values()] });
    });
  });

  const removeArchive = server.addHook("agent.archive.after", async ({ agent }) => {
    drafts.delete(agent.id);
  });

  return () => {
    removeArchive();
    listeners.clear();
    drafts.clear();
  };
}
