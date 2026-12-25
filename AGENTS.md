# Agent guide

`paseo-composer-sync` is a Paseo plugin that keeps a running session's composer text in sync between the desktop and phone apps. The repository root is the plugin, which Paseo compiles directly. User-facing behavior is in [README.md](README.md).

## Layout

- `paseo-plugin.json`: plugin manifest (`id: "hypnotox-composer-sync"`, `requirements.paseo: ">=0.20.3"`).
- `index.server.ts`: daemon entry. Holds in-memory drafts per agent, serves `composer-sync.put` and `composer-sync.watch`, and drops entries on `agent.archive.after`.
- `server/core.mjs` lets the plugin host the elected worker. Keep draft writes, subscriptions and draft metadata out of shared runtime operations, hooks and SQLite.
- `index.client.tsx`: client entry. Starts the sync engine and registers an invisible composer pill item that watches mounted composers through `useComposers`.
- `client/sync.ts`: `ComposerSync` engine (throttled sends, quiet-window reconciliation, offline/reconnect handling, retry) and `startSync` wiring against `PluginClientContext`.
- `shared/drafts.ts`: draft type, `MAX_TEXT` limit, and RPC/subscription contracts (`putDraftRpc`, `watchDrafts`). Both sides import it; it must not import Node built-ins.
- `tests/`: Vitest suites for the sync engine (`tests/engine.test.ts`, using fake timers) and server handlers (`tests/server.test.ts`).

## Repository rules

- Keep the Paseo plugin ID `hypnotox-composer-sync` stable for app consent. Preserve `composer-sync.put` and `composer-sync.watch` for the live client/server protocol.
- Server code must run under Node's type stripping (no enums or parameter properties; `erasableSyntaxOnly`). Keep `.js` relative import specifiers in `index.server.ts` and extensionless specifiers in client files so Paseo's bundler, `tsc`, and `vitest` all resolve them.
- Plugin code (`index.*`, `client/`, `shared/`) must not import `@getpaseo/client` or `@getpaseo/protocol`, not even types; derive needed types from `@getpaseo/plugin/*`. `shared/` must not import `node:*`.
- Probe Paseo behavior only with a throwaway daemon home or throwaway agents; never install, reload, or reconfigure the user's live plugin or daemon without approval.
- Never commit machine-specific absolute paths, credentials, or local run logs. Docs describe how the plugin and Paseo behave in general.
- Use Conventional Commits with one concern per commit, through ordinary `git commit` with the existing Git identity and signing configuration; never add attribution trailers (`Co-Authored-By`, etc.).

## Paseo constraints behind the design

- Paseo exposes plugin composer handles (`useComposers({ agentId })`, `client.composers({ agentId })`) only for running sessions, not for unstarted draft sessions or the New workspace screen.
- A composer pill item mounts for every visible running agent tab on both desktop and phone, which is where typing happens; returning `null` observes keystrokes without adding UI.
- Paseo keeps a separate per-device local draft store and re-subscribes on reconnect. The first prompt observed after mount is treated as a baseline rather than an edit so opening a tab never sends a stale local draft, and cleared composers stay stored as `""` so waking devices still empty their input.
- When a subscription handler returns a promise (including `async`), settling that promise closes the subscription; `watchDrafts` returns immediately when `signal.aborted` is already true and stays pending until `signal` aborts.

## Commands and gates

- Run `npm ci` with Node 22.18 or newer. Pin the [core library](https://github.com/hypnotox/paseo-plugin-core) by Git tag and `plugin-ci.yml` to the corresponding commit. Pin `plugin-release.yml` independently. Commit the lockfile with dependency changes.
- `npm run check`: formatting, lint, types, dead code, and tests; CI runs the same. `npm run format` applies formatting and import order. Use `npx vitest run <file>` for targeted test runs.

Before committing, review the full diff, then run `npm run check`.
