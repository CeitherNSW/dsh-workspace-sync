# Workspace sync

Mirrors this machine's DeepSeek Harness home directory (`~/.dsh`) into a git
working tree and pushes it to a **credentialed remote you own**, so sessions,
settings, credentials references and installed plugins follow you between
machines.

Everything runs locally. The plugin never talks to any service other than the
git remote (or the optional sync hub) that you configure.

## What it does

1. **Scan** — walks the harness home, hashes every file (SHA-256), and applies
   the ignore list.
2. **Mirror** — copies new and changed files into the working tree
   (`~/.dsh-workspace-sync/data`) and removes files **this device previously
   mirrored** that no longer exist at the source. A manifest under
   `~/.dsh-workspace-sync/.dsh-sync/` records the hashes, so an unchanged file
   is never rewritten. The manifest is device-local (kept out of git), so
   another machine's files are never deleted.
3. **Publish** — commits the change (`sync <device> <time> (<reason>)`) and
   pushes it. When another machine pushed first, the local commit is rebased on
   top; if that conflicts, the working tree is rebuilt from **this machine's
   own harness home** and recommitted, because the mirror is derived data.

Nothing is ever deleted from the harness home by this plugin: synchronization is
one-way, `~/.dsh` → git. It **pushes**; it does not pull a remote mirror back
into `~/.dsh`. To restore on a new machine see [Restoring on a new
machine](#restoring-on-a-new-machine).

## Transports

| Transport | Use when | Configuration |
|---|---|---|
| `git` (default) | your machines can reach a git host | `remote`, `branch`, one token |
| `hub` | machines must not hold a repository token, or the payload is large | `hub.baseUrl`, `hub.repo`, `hub.tokenRef` |

The **hub** transport talks to the small self-hosted service in
[`server/`](../../server) using the contract in [HUB-API.md](../../docs/HUB-API.md).
It is content-addressed: only blobs the server is missing are uploaded. The
reference server is dependency-free and can run on any small host. The plugin
uses the hub for **publishing** (plan → upload → commit, remembering the
returned revision and retrying a stale-revision conflict); the hub's
fetch/download half exists in the contract and server but is not yet consumed
by the plugin — restoring a machine from the hub is manual today.

## Required remote repository

A **private** git repository you control, reachable over HTTPS or SSH:

- GitHub: `https://github.com/<you>/<repo>.git` (fine-grained token with
  *Contents: read and write*), or `git@github.com:<you>/<repo>.git`.
- GitLab / Gitea / Gitee / Bitbucket / self-hosted: any HTTPS remote that
  accepts a personal access token, or any SSH remote your key can reach.

HTTPS remotes are recommended because the token is passed to `git` through the
process environment and a one-shot credential helper — it is never written to
disk, never placed in the command line, and redacted from every log line.

## Configuration

The row is inserted by this bundle and can be overridden from the user's own
`cordis.patch.yml` layer without touching the bundle:

```yaml
- id: workspace-sync
  name: dsh-workspace-sync
  config:
    remote: https://github.com/<you>/dsh-workspace-sync.git
    branch: main
    enabled: true
    autoSync: true          # push after each turn and on the interval
    debounceMs: 45000
    intervalMinutes: 30
    gitCredentialRef: dsh-workspace-sync/git-token
    tokenEnv: DSH_SYNC_GIT_TOKEN
```

| Field | Default | Meaning |
|---|---|---|
| `dshHome` | `<home>/.dsh` | Directory to mirror. |
| `worktreeDir` | `<home>/.dsh-workspace-sync` | Working tree. Must stay **outside** `dshHome`. |
| `transport` | `git` | `git` or `hub`. |
| `remote` / `branch` | `''` / `main` | Git remote and branch. |
| `enabled` | `true` | Master switch. |
| `autoSync` | `false` | Push after each turn and on the interval. |
| `debounceMs` | `45000` | Quiet period before an automatic push. |
| `intervalMinutes` | `0` | Extra periodic push; `0` disables it. |
| `maxFileBytes` | `8388608` | Skip individual files larger than this. |
| `includeHeavy` | `false` | Mirror downloaded toolchains (`dsh-runtimes/**`) and installed dependencies (`**/node_modules/**`). |
| `ignore` | `[]` | Extra exclude globs on top of the defaults. |
| `authorName` / `authorEmail` | `DSH Workspace Sync` | Commit identity, passed per-commit only. |
| `gitCredentialRef` | `dsh-workspace-sync/git-token` | Credential record read at each operation. |
| `tokenEnv` | `DSH_SYNC_GIT_TOKEN` | Ambient fallback used when the record is absent. |
| `httpRoute` | `true` | Register the three same-origin routes the UI uses (status, sync, config). |

## Default ignore list

```
**/session.lock   **/*.lock   .credentials.yaml   **/.credentials.yaml
cache/**   telemetry/**   attachments/**   **/*.tmp   **/.DS_Store   logs/**
dsh-runtimes/**   **/node_modules/**          (unless includeHeavy: true)
```

Measured on a real harness home, these defaults reduce the mirror from ~6.9k
files / 188 MB to ~190 files / 54 MB without losing any session, settings or
plugin metadata.

`attachments/**` is excluded because that directory holds large binary blobs;
`dsh-runtimes/**` and `node_modules/**` are downloadable or restorable by the
harness itself. Add any of them back deliberately if you want them mirrored.

## Security

- `.credentials.yaml` is **never** copied: the repository holds only a
  reference name, and secret values stay in the local credential store.
- The git token is injected through `DSH_SYNC_TOKEN` in the child process
  environment plus a one-shot `credential.helper`, and every log line is run
  through a redaction pass.
- The HTTP routes this bundle registers are `auth: 'required'` (owner Peer
  only), and the mutating one additionally demands a guard header, so a
  cross-site request cannot trigger a push.
- Synchronization is one-way; nothing in the remote can modify the local
  harness home.

## Restoring on a new machine

The plugin pushes; it does not pull. To bring a fresh machine up to date, copy
the mirror back by hand once — the plugin then keeps it current from there:

```sh
# 1. clone the mirror branch (not `main`, which holds the plugin source)
git clone --branch sync git@github.com:<you>/dsh-workspace-sync.git dsh-sync

# 2. back up any existing harness home first
mv ~/.dsh ~/.dsh.before-restore
mkdir -p ~/.dsh

# 3. copy the mirrored data over, keeping the new machine's secrets
cp -a dsh-sync/data/. ~/.dsh/
#    do NOT copy `.credentials.yaml` from git — it is excluded on purpose;
#    re-enter the tokens on the new machine (Settings → Workspace sync, or the
#    harness credential UI).

# 4. start DeepSeek Harness and check Settings → Workspace sync
```

Notes:

- `dsh-runtimes/**`, `attachments/**` and `node_modules/**` are excluded by
  default, so they are not restored. The harness re-downloads toolchains on
  demand; reinstall plugins with your package manager or **Plugins → Add
  plugin** (the profile's `package.json` and `pnpm-lock.yaml` are mirrored).
- The mirror holds a profile whose plugin list includes `dsh-workspace-sync`
  itself as a `link:` to the old machine's path. After restoring, install the
  bundle again from its current location and let the plugin manager rewrite
  that link — otherwise the row will point at a missing directory.
- Because the mirror is three-way-safe only per device: a restored machine
  starts with the manifest it copied, so it treats those paths as its own and
  will delete files it later removes locally. That is the intended mirror
  behaviour.

## Agent tool

`workspace_sync` exposes the same operations to the agent:

| `action` | Effect |
|---|---|
| `status` | Current mirror and last-run summary. |
| `check` | Connectivity probe against the remote or hub. |
| `plan` | Pending added / changed / removed counts without pushing. |
| `sync` | Mirror and push (`push: false` commits locally only). |

## Limitations

- Concurrent edits inside a single turn are debounced; the last event wins.
- The first push of a large harness home takes as long as the upload does.
- `attachments/**` and other ignored paths are not backed up here.
- The working tree is derived data: never edit it by hand.
