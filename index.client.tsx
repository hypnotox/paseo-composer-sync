import { type PluginClientContext, type PluginComposerPillItemProps, useComposers } from "@getpaseo/plugin/client";
import { useEffect, useSyncExternalStore } from "react";
import { type ComposerSync, startSync } from "./client/sync";

let activeSync: ComposerSync | null = null;
const syncListeners = new Set<() => void>();

function setActiveSync(next: ComposerSync | null) {
  activeSync = next;
  for (const listener of syncListeners) listener();
}

function subscribeSync(listener: () => void) {
  syncListeners.add(listener);
  return () => {
    syncListeners.delete(listener);
  };
}

const getActiveSync = () => activeSync;

/**
 * Watches the text of each composer on screen. A composer pill item mounts for every visible
 * agent tab, on the desktop and on the phone, which is where typing happens; it shows nothing.
 */
function ComposerSyncProbe({ agentId }: PluginComposerPillItemProps) {
  const sync = useSyncExternalStore(subscribeSync, getActiveSync, getActiveSync);
  const [composer] = useComposers({ agentId });
  const prompt = composer?.prompt;
  useEffect(() => sync?.mount(agentId), [agentId, sync]);
  useEffect(() => {
    if (prompt !== undefined) sync?.observe(agentId, prompt);
  }, [agentId, prompt, sync]);
  return null;
}

export default function contribute(client: PluginClientContext) {
  const { sync, stop } = startSync(client);
  setActiveSync(sync);
  const removePill = client.addComposerPillItem({ id: "composer-sync", title: "Composer sync", Component: ComposerSyncProbe });
  return () => {
    void removePill();
    stop();
    if (activeSync === sync) setActiveSync(null);
  };
}
