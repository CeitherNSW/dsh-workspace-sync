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
   (`~/.dsh-workspace-sync/data`) and deletes mirror files that no longer
   exist at the source. A manifest under `~/.dsh-workspace-sync/.dsh-sync/`
   records the hashes, so an unchanged file is never rewritten.
3. **Publish** — commits the change (`sync <device> <time> (<reason>)`) and
   pushes it. When another machine pushed first, the local commit is rebased on
   top; if that conflicts, the working tree is regenerated from the remote and
   recommitted, because the mirror is derived data.

Nothing is ever deleted from the harness home by this plugin: synchronization is
one-way, `~/.dsh` → git.

## Transports

| Transport | Use when | Configuration |
|---|---|---|
| `git` (default) | your machines can reach a git host | `remote`, `branch`, one token |
| `hub` | machines must not hold a repository token, or the payload is large | `hub.baseUrl`, `hub.repo`, `hub.tokenRef` |

The **hub** transport talks to the small self-hosted service in
[`server/`](../../server) using the contract in [HUB-API.md](../../docs/HUB-API.md).
It is content-addressed: only blobs the server is missing are uploaded. The
reference server is dependency-free and can run on any small host.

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
| `httpRoute` | `true` | Register the same-origin status route used by the UI. |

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
