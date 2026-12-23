import type { PluginClientContext } from "@getpaseo/plugin/client";
import { type Draft, putDraftRpc, watchDrafts } from "../shared/drafts";

/** While typing, the text goes to the daemon at most this often. */
export const SEND_EVERY_MS = 250;
/** Text from another device waits until this app's own typing has paused this long. */
export const QUIET_MS = 1500;
/** A failed send is tried again after this long; a reconnect also sends what is pending. */
export const RETRY_MS = 3000;

interface AgentState {
  /** Mounted composers of the agent on this app; the text is only watched while one is. */
  mounted: number;
  /** The prompt last seen in a mounted composer, or last put into it; null before the first. */
  observed: string | null;
  /** The next prompt seen is where the composer stands, not an edit: set until a composer mounts. */
  baseline: boolean;
  /** The daemon's latest draft as this app knows it. */
  shared: Draft | null;
  /** A local edit the daemon has not stored yet; while set, text from elsewhere is not applied. */
  dirty: boolean;
  lastEdit: number;
  inflight: boolean;
  sendTimer: ReturnType<typeof setTimeout> | null;
  applyTimer: ReturnType<typeof setTimeout> | null;
}

/** What the engine needs from Paseo, so it can run against a fake in a test. */
export interface SyncHost {
  /** The agent's composer, opened or not; null for an unknown or archived agent. */
  composer(agentId: string): { readonly prompt: string; setPrompt(text: string): void } | null;
  put(input: { agentId: string; text: string; origin: string }): Promise<{ rev: number }>;
  now(): number;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Keeps each running session's composer text the same on every app. Local typing goes to the
 * daemon (throttled); text from another app replaces the local text once this app has been
 * quiet for `QUIET_MS`, and never while a local edit is unsent: the device being typed on wins.
 */
export class ComposerSync {
  readonly origin = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  private readonly host: SyncHost;
  private readonly agents = new Map<string, AgentState>();
  private stopped = false;

  constructor(host: SyncHost) {
    this.host = host;
  }

  private state(agentId: string): AgentState {
    let state = this.agents.get(agentId);
    if (!state) {
      state = {
        mounted: 0,
        observed: null,
        baseline: true,
        shared: null,
        dirty: false,
        lastEdit: 0,
        inflight: false,
        sendTimer: null,
        applyTimer: null,
      };
      this.agents.set(agentId, state);
    }
    return state;
  }

  /** A composer of the agent appeared on screen; returns the call for when it goes away. */
  mount(agentId: string): () => void {
    const state = this.state(agentId);
    state.mounted += 1;
    return () => {
      state.mounted -= 1;
      if (state.mounted === 0) state.baseline = true;
    };
  }

  /** The prompt of a mounted composer, each time it changes. */
  observe(agentId: string, prompt: string) {
    if (this.stopped) return;
    const state = this.state(agentId);
    if (state.baseline) {
      state.baseline = false;
      // First sight after mounting: the text is a baseline, not an edit. Paseo keeps its own
      // draft per device, which may be older than what another device typed since.
      state.observed = prompt;
      this.reconcile(agentId);
      return;
    }
    if (prompt === state.observed) return;
    state.observed = prompt;
    state.lastEdit = this.host.now();
    if (state.shared && prompt === state.shared.text && !state.inflight) {
      state.dirty = false;
      this.clearSendTimer(state);
      return;
    }
    state.dirty = true;
    this.scheduleSend(agentId, SEND_EVERY_MS);
  }

  /** The daemon's drafts after (re)subscribing: take newer ones, then send what is still pending. */
  snapshot(drafts: readonly Draft[]) {
    for (const draft of drafts) this.receive(draft);
    for (const [agentId, state] of this.agents) {
      if (!state.dirty) continue;
      // Replaces a waiting retry: the connection is back now.
      this.clearSendTimer(state);
      this.scheduleSend(agentId, 0);
    }
  }

  /** A draft the daemon stored, from any app including this one. */
  receive(draft: Draft) {
    if (this.stopped) return;
    const state = this.state(draft.agentId);
    if (state.shared && draft.rev <= state.shared.rev) return;
    state.shared = draft;
    if (draft.origin !== this.origin) this.reconcile(draft.agentId);
  }

  stop() {
    this.stopped = true;
    for (const state of this.agents.values()) {
      this.clearSendTimer(state);
      if (state.applyTimer) clearTimeout(state.applyTimer);
    }
    this.agents.clear();
  }

  /** Puts the daemon's text into the composer, unless this app has its own edit going. */
  private reconcile(agentId: string) {
    const state = this.state(agentId);
    if (state.applyTimer) clearTimeout(state.applyTimer);
    state.applyTimer = null;
    const shared = state.shared;
    if (this.stopped || !shared || state.dirty || state.inflight) return;
    const wait = state.lastEdit + QUIET_MS - this.host.now();
    if (wait > 0) {
      state.applyTimer = setTimeout(() => this.reconcile(agentId), wait);
      return;
    }
    const composer = this.host.composer(agentId);
    if (!composer || composer.prompt === shared.text) return;
    // Set first, so the change this causes is not taken for typing.
    state.observed = shared.text;
    composer.setPrompt(shared.text);
  }

  private scheduleSend(agentId: string, delay: number) {
    const state = this.state(agentId);
    if (state.sendTimer || state.inflight || this.stopped) return;
    state.sendTimer = setTimeout(() => {
      state.sendTimer = null;
      void this.send(agentId);
    }, delay);
  }

  private clearSendTimer(state: AgentState) {
    if (state.sendTimer) clearTimeout(state.sendTimer);
    state.sendTimer = null;
  }

  private async send(agentId: string) {
    const state = this.state(agentId);
    if (!state.dirty || state.observed === null || state.inflight || this.stopped) return;
    const text = state.observed;
    state.inflight = true;
    try {
      const { rev } = await this.host.put({ agentId, text, origin: this.origin });
      if (!state.shared || rev > state.shared.rev) state.shared = { agentId, text, rev, origin: this.origin };
      state.dirty = state.observed !== text;
    } catch (err) {
      console.warn(`[composer-sync] send failed, retrying: ${message(err)}`);
      state.inflight = false;
      this.scheduleSend(agentId, RETRY_MS);
      return;
    }
    state.inflight = false;
    if (state.dirty) this.scheduleSend(agentId, SEND_EVERY_MS);
    else if (state.shared && state.shared.origin !== this.origin) this.reconcile(agentId);
  }
}

/** Runs the engine against this app's composers and the daemon until the returned stop runs. */
export function startSync(client: PluginClientContext): { sync: ComposerSync; stop: () => void } {
  const sync = new ComposerSync({
    composer: (agentId) => client.composers({ agentId })[0] ?? null,
    put: (input) => client.rpc(putDraftRpc, input),
    now: () => Date.now(),
  });
  const handle = client.subscribe(
    watchDrafts,
    {},
    (event) => (event.kind === "snapshot" ? sync.snapshot(event.drafts) : sync.receive(event.draft)),
    { onClosed: ({ error }) => console.warn(`[composer-sync] subscription closed${error ? `: ${error.message}` : ""}`) },
  );
  void handle.ready.catch((err: unknown) => console.warn(`[composer-sync] subscribe failed: ${message(err)}`));
  return {
    sync,
    stop: () => {
      handle();
      sync.stop();
    },
  };
}
