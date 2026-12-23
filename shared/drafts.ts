import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * The text last typed into a running session's composer on any device. `rev` grows with every
 * change; it starts from the daemon's start time, so it keeps growing across daemon restarts.
 * `origin` names the app instance that typed it, so that instance can skip its own echo.
 */
const draftSchema = z.object({
  agentId: z.string(),
  text: z.string(),
  rev: z.number(),
  origin: z.string(),
});
export type Draft = z.output<typeof draftSchema>;

/** Large pastes still sync; anything bigger is not a prompt draft. */
export const MAX_TEXT = 500_000;

/** Stores what this app's composer holds now; answers with the revision it got. */
export const putDraftRpc = defineRpc({
  name: "composer-sync.put",
  input: z.object({ agentId: z.string(), text: z.string().max(MAX_TEXT), origin: z.string() }),
  output: z.object({ rev: z.number() }),
});

/**
 * Every stored draft when subscribing (and again after each reconnect, since Paseo re-subscribes),
 * then each change as it is stored, including this app's own.
 */
export const watchDrafts = defineSubscription({
  name: "composer-sync.watch",
  input: z.object({}),
  event: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("snapshot"), drafts: z.array(draftSchema) }),
    z.object({ kind: z.literal("draft"), draft: draftSchema }),
  ]),
});
