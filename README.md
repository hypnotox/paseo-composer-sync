# paseo-composer-sync

A [Paseo](https://paseo.sh) plugin (`hypnotox-composer-sync`, display name **Composer sync**) that syncs a running session's composer text between the desktop and phone apps. Text typed on either device appears in the same session's composer on the other shortly after, and sending the message clears it on both.

Part of [paseo-plugins](https://github.com/hypnotox/paseo-plugins), a catalog of published Paseo plugins.

## Requirements

- Paseo Git installation and updates need **npm** on the daemon host and access to GitHub. Paseo installs the pinned [paseo-plugin-core](https://github.com/hypnotox/paseo-plugin-core) library automatically. For a local path install, run `npm ci` in the checkout first.
- **Paseo 0.20.3+** with `pluginsEnabled`.

## Installation

```bash
paseo daemon config set pluginsEnabled true
paseo plugin install git:hypnotox/paseo-composer-sync
```

Run `paseo plugin ls` to confirm `hypnotox-composer-sync` is `running`.

**Each app asks once whether to allow the plugin** (desktop and phone separately). An app that has not allowed it neither sends nor receives drafts.

- **Update:** `paseo plugin update hypnotox-composer-sync`
- **Remove:** `paseo plugin remove hypnotox-composer-sync` (each app keeps its own local drafts)

## Behavior and limitations

Nothing to configure or click: type in either app.

- **Running sessions only.** Unstarted draft sessions and the New workspace screen are not synced; Paseo only lets plugins watch and update composers by agent for running sessions.
- **Text only.** Attached images and files stay on the device where they were added.
- **The device you type on wins.** Text from another device replaces local text only after 1.5 s without local typing, and never while a local edit has not yet reached the daemon. If both devices type at once, both converge on whichever edit reached the daemon last.
- **Cursor moves to the end** when text from another device arrives.
- **Offline and reconnect.** A device that was asleep or offline catches up when it reconnects. Text typed while offline is kept and sent on reconnect rather than being overwritten by older text on the daemon.
- **Memory only.** Shared drafts live in the daemon's memory. After a daemon restart, each app keeps its own Paseo draft until someone types again.
- **Draft privacy.** Composer Sync sends drafts directly to subscribed apps. It keeps draft text, metadata and subscription events out of shared runtime hooks and SQLite.
- **Diagnostics.** Client warnings are logged with the `[composer-sync]` prefix; nothing is logged during normal operation.

## How it works

When an agent opens, Composer Sync joins the [shared runtime](https://github.com/hypnotox/paseo-plugin-core/blob/v0.4.0/runtime.md). Its bundled core can host other plugins' modules if elected. Draft sync works independently and continues when the runtime changes leaders. No separate core installation is needed.

- **Daemon (`index.server.ts`):** stores the latest draft `{ agentId, text, rev, origin }` per running agent in memory. `composer-sync.put` stores updates (deduplicating unchanged text and retaining `""` clears so reconnecting devices still empty their composer); `composer-sync.watch` pushes a snapshot of all stored drafts on subscribe and broadcasts subsequent updates. Archiving an agent removes its entry.
- **Watching the composer (`index.client.tsx`):** registers an invisible composer pill item that mounts for every visible running agent tab on desktop and phone and reads the current prompt through `useComposers({ agentId })`.
- **Sync engine (`client/sync.ts`):** treats the first prompt observed after mount as a baseline so opening a tab never sends a stale local draft. Outgoing edits are throttled to at most once every 250 ms and retried after 3 s on failure (or immediately when a reconnect snapshot arrives). Remote updates are applied via `client.composers({ agentId })[0].setPrompt`, recording the new text first so the update is not echoed back.

## Development

```bash
npm ci
npm run check
```

Requires Node 22.18 or newer and local loopback access for the runtime test. See [AGENTS.md](AGENTS.md) for the repository layout and rules.

## Releases

Composer Sync has its own version. Before 1.0, use `npm version minor --no-git-tag-version --ignore-scripts` for features or replace `minor` with `patch` for fixes. Run `npm run check` and commit just the package and lockfile version changes.

Create an annotated `vX.Y.Z` tag on that commit with the release notes in its message. Pushing the tag publishes a [GitHub release](https://github.com/hypnotox/paseo-composer-sync/releases) after CI passes and the tag matches both files.

## License

AGPL-3.0-only, see [LICENSE](LICENSE) and [NOTICE](NOTICE).
