# Workspace sync

Mirrors this machine's DeepSeek Harness home directory (`~/.dsh`) into a git
working tree and pushes it to a private remote you own, so sessions, settings
and installed plugins follow you between machines.

## What it does

- **Scan** — walks `~/.dsh`, hashes every file with SHA-256 and applies the
  ignore list below.
- **Mirror** — copies new and changed files into
  `~/.dsh-workspace-sync/data` and removes files this device previously
  mirrored whose source is gone. A device-local manifest records the hashes,
  so unchanged files are never rewritten and another machine's files are never
  deleted.
- **Publish** — commits (`sync <device> <time> (<reason>)`) and pushes. If
  another machine pushed first, the local commit is rebased on top; when that
  conflicts, the working tree is rebuilt from this machine's own harness home
  and recommitted, because the mirror is derived data.

Synchronization is one-way, `~/.dsh` → git. Nothing in the remote can modify
the local harness home, and nothing local is ever deleted by this plugin.

## Using it

1. Create a **private** repository and a token with *Contents: read and write*.
2. Open **Settings → Workspace sync** and set the remote, branch and token.
3. Press **Sync now**, or turn on **Sync automatically** to push after each turn
   and on a fixed interval.

The same operations are available to the agent through the `workspace_sync`
tool (`status`, `check`, `plan`, `sync`). The plugin **pushes only**; to
restore on a new machine, clone the mirror branch and copy its `data/` into
`~/.dsh` (see the README's "Restoring on a new machine" section).

A status pill under the composer shows the current state and starts a sync when
clicked.

## Transports

The default transport is a **git remote**. For machines that must not hold a
repository token, the bundle also ships a `hub` transport that talks to a small
self-hosted service; see the bundled `server/` reference implementation and the
`docs/HUB-API.md` contract in the same repository.

## What is not synchronized

```
**/session.lock   **/*.lock   .credentials.yaml   **/.credentials.yaml
cache/**   telemetry/**   attachments/**   **/*.tmp   **/.DS_Store   logs/**
dsh-runtimes/**   **/node_modules/**          (unless includeHeavy: true)
```

`.credentials.yaml` is deliberately excluded: the repository holds only
credential *reference* names, and secret values stay in the local credential
store. `attachments/**` is excluded because it holds large binary blobs.

## Requirements and limitations

- Requires `git` on `PATH` (macOS ships it with the developer tools).
- Commits use an explicit per-commit identity; no global git configuration is
  read or written.
- HTTPS tokens are passed to `git` through the process environment and a
  one-shot credential helper — never on the command line, never on disk, and
  redacted from logs.
- The three HTTP routes the UI uses are owner-authenticated; the two mutating
  ones (sync, config) also require a guard header, so a cross-site request
  cannot trigger a push or a config write.
- The working tree is derived data and must not be edited by hand.
